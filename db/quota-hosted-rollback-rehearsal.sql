-- REVIEW ONLY: rollback-only schema rehearsal. Not a deployable migration.
-- Derived from Agent main 9f0e571c8eaf4eac528e8b7bfd6b5d75b5bb20c2, candidate blob e9ac71cf41e3daec9a95423a3806f4d080c4a1a7.
-- No prospective service wrappers, credentials, or live provider authorization.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
 IF current_setting('server_version_num')::int < 170000 OR current_setting('server_version_num')::int >= 180000 THEN RAISE EXCEPTION 'QUOTA_PG17_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND rolcreaterole AND NOT rolsuper) OR NOT has_database_privilege(current_user,current_database(),'CREATE') THEN RAISE EXCEPTION 'QUOTA_INSTALLER_POSTURE_DENIED'; END IF;
 IF to_regnamespace('eternyx_intelligence_quota') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_intelligence_quota_owner') THEN RAISE EXCEPTION 'QUOTA_NAME_COLLISION'; END IF;
END $$;
CREATE ROLE eternyx_intelligence_quota_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
-- Temporary SET privilege exists only within this transaction.
DO $$ BEGIN EXECUTE format('GRANT eternyx_intelligence_quota_owner TO %I WITH SET TRUE, INHERIT FALSE',current_user); END $$;
CREATE SCHEMA eternyx_intelligence_quota AUTHORIZATION eternyx_intelligence_quota_owner;
SET LOCAL ROLE eternyx_intelligence_quota_owner;
REVOKE ALL ON SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;
CREATE TABLE eternyx_intelligence_quota.gate(
 singleton boolean PRIMARY KEY CHECK(singleton), last_at timestamptz NOT NULL
);
INSERT INTO eternyx_intelligence_quota.gate VALUES(true,'-infinity');
CREATE TABLE eternyx_intelligence_quota.attempts(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 request_key text NOT NULL UNIQUE CHECK(request_key ~ '^[A-Za-z0-9_-]{1,64}$'),
 product text NOT NULL CHECK(product IN ('agent','universe')),
 reserved_at timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN ('reserved','claimed','settled','uncertain','reconciled')),
 fence uuid UNIQUE,
 cost_micro bigint CHECK(cost_micro=0),
 CHECK((state IN ('reserved','claimed','uncertain') AND cost_micro IS NULL) OR (state IN ('settled','reconciled') AND cost_micro IS NOT NULL)),
 CHECK(state<>'claimed' OR fence IS NOT NULL),
 CHECK(state<>'reserved' OR fence IS NULL)
);
CREATE INDEX quota_attempt_time ON eternyx_intelligence_quota.attempts(reserved_at);
CREATE INDEX quota_attempt_state ON eternyx_intelligence_quota.attempts(state);
CREATE TABLE eternyx_intelligence_quota.events(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 attempt_id uuid NOT NULL REFERENCES eternyx_intelligence_quota.attempts(id),
 at timestamptz NOT NULL,
 kind text NOT NULL CHECK(kind IN ('reserved','claimed','settled','uncertain','reconciled')),
 evidence_id uuid,
 CHECK((kind='reconciled')=(evidence_id IS NOT NULL))
);
-- Forced RLS with an explicit owner-only policy. No public or service role access.
ALTER TABLE eternyx_intelligence_quota.gate ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_intelligence_quota.gate FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_intelligence_quota.attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_intelligence_quota.attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_intelligence_quota.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_intelligence_quota.events FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_gate ON eternyx_intelligence_quota.gate TO eternyx_intelligence_quota_owner USING(true) WITH CHECK(true);
CREATE POLICY owner_attempt ON eternyx_intelligence_quota.attempts TO eternyx_intelligence_quota_owner USING(true) WITH CHECK(true);
CREATE POLICY owner_event ON eternyx_intelligence_quota.events TO eternyx_intelligence_quota_owner USING(true) WITH CHECK(true);

-- All state transitions serialize on this single row, including recovery.
-- Read time AFTER obtaining the lock. Explicit time is for owner-only CI vectors.
CREATE FUNCTION eternyx_intelligence_quota.lock_time(p_at timestamptz DEFAULT NULL)
RETURNS timestamptz LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE prior timestamptz; t timestamptz;
BEGIN
 SELECT last_at INTO STRICT prior FROM eternyx_intelligence_quota.gate WHERE singleton FOR UPDATE;
 t:=coalesce(p_at,clock_timestamp());
 IF NOT isfinite(t) OR t<prior THEN RAISE EXCEPTION 'QUOTA_CLOCK_DENIED'; END IF;
 UPDATE eternyx_intelligence_quota.gate SET last_at=t WHERE singleton;
 RETURN t;
END $$;

CREATE FUNCTION eternyx_intelligence_quota.reserve_internal(p_product text,p_key text,p_cost bigint,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; a uuid;
BEGIN
 IF p_product IS NULL OR p_product NOT IN ('agent','universe') OR p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{1,64}$' OR p_cost IS DISTINCT FROM 0 THEN
  RAISE EXCEPTION 'QUOTA_ADMISSION_DENIED';
 END IF;
 t:=eternyx_intelligence_quota.lock_time(p_at);
 IF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE request_key=p_key) THEN RAISE EXCEPTION 'QUOTA_DUPLICATE_REQUEST'; END IF;
 IF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE state='uncertain') THEN RAISE EXCEPTION 'QUOTA_RECONCILIATION_REQUIRED'; END IF;
 IF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE state IN ('reserved','claimed')) THEN RAISE EXCEPTION 'QUOTA_CONCURRENCY_LIMIT'; END IF;
 IF (SELECT count(*) FROM eternyx_intelligence_quota.attempts WHERE reserved_at>t-interval '24 hours')>=40 THEN RAISE EXCEPTION 'QUOTA_DAY_LIMIT'; END IF;
 IF (SELECT count(*) FROM eternyx_intelligence_quota.attempts WHERE reserved_at>t-interval '60 seconds')>=10 THEN RAISE EXCEPTION 'QUOTA_MINUTE_LIMIT'; END IF;
 INSERT INTO eternyx_intelligence_quota.attempts(request_key,product,reserved_at,state) VALUES(p_key,p_product,t,'reserved') RETURNING id INTO a;
 INSERT INTO eternyx_intelligence_quota.events(attempt_id,at,kind) VALUES(a,t,'reserved');
 RETURN jsonb_build_object('attemptId',a,'state','reserved','externalDispatch',false,'costMicroUsd',NULL);
END $$;

CREATE FUNCTION eternyx_intelligence_quota.claim_internal(p_product text,p_id uuid,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; f uuid;
BEGIN
 t:=eternyx_intelligence_quota.lock_time(p_at);
 UPDATE eternyx_intelligence_quota.attempts SET state='claimed',fence=pg_catalog.gen_random_uuid()
 WHERE id=p_id AND product=p_product AND state='reserved' RETURNING fence INTO f;
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_RESERVED'; END IF;
 INSERT INTO eternyx_intelligence_quota.events(attempt_id,at,kind) VALUES(p_id,t,'claimed');
 RETURN jsonb_build_object('attemptId',p_id,'state','claimed','fence',f,'externalDispatch',false);
END $$;

CREATE FUNCTION eternyx_intelligence_quota.finish_internal(p_product text,p_id uuid,p_fence uuid,p_outcome text,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; s text;
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('synthetic-zero','uncertain') THEN RAISE EXCEPTION 'QUOTA_OUTCOME_DENIED'; END IF;
 t:=eternyx_intelligence_quota.lock_time(p_at);
 s:=CASE WHEN p_outcome='synthetic-zero' THEN 'settled' ELSE 'uncertain' END;
 UPDATE eternyx_intelligence_quota.attempts SET state=s,cost_micro=CASE WHEN s='settled' THEN 0 ELSE NULL END
 WHERE id=p_id AND product=p_product AND state='claimed' AND fence=p_fence;
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_FENCE_DENIED'; END IF;
 INSERT INTO eternyx_intelligence_quota.events(attempt_id,at,kind) VALUES(p_id,t,s);
 RETURN jsonb_build_object('attemptId',p_id,'state',s,'externalDispatch',false,'costMicroUsd',CASE WHEN s='settled' THEN 0 ELSE NULL END);
END $$;

CREATE FUNCTION eternyx_intelligence_quota.recover_internal(p_id uuid,p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz;
BEGIN
 t:=eternyx_intelligence_quota.lock_time(p_at);
 UPDATE eternyx_intelligence_quota.attempts SET state='uncertain' WHERE id=p_id AND state IN ('reserved','claimed');
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_INTERRUPTED'; END IF;
 INSERT INTO eternyx_intelligence_quota.events(attempt_id,at,kind) VALUES(p_id,t,'uncertain');
END $$;
CREATE FUNCTION eternyx_intelligence_quota.reconcile_internal(p_id uuid,p_evidence uuid,p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz;
BEGIN
 IF p_evidence IS NULL THEN RAISE EXCEPTION 'QUOTA_EVIDENCE_REQUIRED'; END IF;
 t:=eternyx_intelligence_quota.lock_time(p_at);
 UPDATE eternyx_intelligence_quota.attempts SET state='reconciled',cost_micro=0 WHERE id=p_id AND state='uncertain';
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_UNCERTAIN'; END IF;
 INSERT INTO eternyx_intelligence_quota.events(attempt_id,at,kind,evidence_id) VALUES(p_id,t,'reconciled',p_evidence);
END $$;


REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;

-- No entrypoints granted or exposed. Exercise internal synthetic behavior only.
DO $$
DECLARE a uuid; f uuid; t timestamptz:='2026-12-09T00:00:00Z'; x jsonb;
BEGIN
 x:=eternyx_intelligence_quota.reserve_internal('agent','rehearsal-1',0,t); a:=(x->>'attemptId')::uuid;
 IF x->'externalDispatch' IS DISTINCT FROM 'false'::jsonb THEN RAISE EXCEPTION 'dispatch grant'; END IF;
 x:=eternyx_intelligence_quota.claim_internal('agent',a,t); f:=(x->>'fence')::uuid;
 PERFORM eternyx_intelligence_quota.finish_internal('agent',a,f,'uncertain',t);
 BEGIN PERFORM eternyx_intelligence_quota.reserve_internal('universe','held',0,t); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_RECONCILIATION_REQUIRED' THEN RAISE; END IF; END;
 PERFORM eternyx_intelligence_quota.reconcile_internal(a,gen_random_uuid(),t);
 IF (SELECT count(*) FROM eternyx_intelligence_quota.events)<>4 THEN RAISE EXCEPTION 'audit mismatch'; END IF;
END $$;
RESET ROLE;
DO $$
DECLARE r text; f record; t record;
BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_intelligence_quota_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb) THEN RAISE EXCEPTION 'owner unsafe'; END IF;
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_intelligence_quota' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)<>3 THEN RAISE EXCEPTION 'RLS posture mismatch'; END IF;
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_intelligence_quota')<>6 THEN RAISE EXCEPTION 'unexpected routine count'; END IF;
 IF EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles owner_role ON owner_role.oid=p.proowner WHERE n.nspname='eternyx_intelligence_quota' AND (p.prosecdef OR owner_role.rolname<>'eternyx_intelligence_quota_owner' OR NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog'],false))) THEN RAISE EXCEPTION 'routine posture mismatch'; END IF;
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator'] LOOP
  IF has_schema_privilege(r,'eternyx_intelligence_quota','USAGE,CREATE') THEN RAISE EXCEPTION 'schema ACL leak'; END IF;
  FOR t IN SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_intelligence_quota' AND c.relkind='r' LOOP
   IF has_table_privilege(r,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'table ACL leak'; END IF;
  END LOOP;
  FOR f IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_intelligence_quota' LOOP
   IF has_function_privilege(r,f.oid,'EXECUTE') THEN RAISE EXCEPTION 'routine ACL leak'; END IF;
  END LOOP;
 END LOOP;
END $$;
-- Never change this to COMMIT. No roles, schema or fixture rows survive.
ROLLBACK;
DO $$ BEGIN
 IF to_regnamespace('eternyx_intelligence_quota') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_intelligence_quota_owner') THEN RAISE EXCEPTION 'QUOTA_ROLLBACK_INCOMPLETE'; END IF;
END $$;
SELECT 'Restricted-installer quota rollback rehearsal passed' AS result;
