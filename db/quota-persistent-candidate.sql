-- REVIEW CANDIDATE ONLY. Not an automatic Supabase migration.
-- Persistent dormant authority; no live dispatch or service grants.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='15s';
DO $$ BEGIN
 IF current_setting('server_version_num')::int NOT BETWEEN 170000 AND 179999 OR NOT EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND rolcreaterole AND NOT rolsuper) OR NOT has_database_privilege(current_user,current_database(),'CREATE') THEN RAISE EXCEPTION 'QUOTA_INSTALLER_DENIED'; END IF;
 IF to_regnamespace('eternyx_intelligence_quota') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_intelligence_quota_owner') THEN RAISE EXCEPTION 'QUOTA_NAME_COLLISION'; END IF;
 IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator'))<>4 THEN RAISE EXCEPTION 'QUOTA_API_ROLES_MISSING'; END IF;
END $$;
CREATE ROLE eternyx_intelligence_quota_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
DO $$ BEGIN EXECUTE format('GRANT eternyx_intelligence_quota_owner TO %I WITH SET TRUE, INHERIT FALSE',current_user); END $$;
CREATE SCHEMA eternyx_intelligence_quota AUTHORIZATION eternyx_intelligence_quota_owner;
SET LOCAL ROLE eternyx_intelligence_quota_owner;
REVOKE ALL ON SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;
CREATE TABLE eternyx_intelligence_quota.gate(
 singleton boolean PRIMARY KEY CHECK(singleton),
 mode text NOT NULL CHECK(mode='dormant'),
 last_at timestamptz NOT NULL
);
INSERT INTO eternyx_intelligence_quota.gate VALUES(true,'dormant','-infinity');
-- Opaque identity bindings must be provisioned by a separately reviewed trusted gateway.
-- Neither product nor tenant/actor identifiers are accepted from an untrusted browser.
CREATE TABLE eternyx_intelligence_quota.principals(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 product text NOT NULL CHECK(product IN ('agent','universe')),
 tenant_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 enabled boolean NOT NULL DEFAULT false,
 UNIQUE(product,tenant_id,actor_id),
 UNIQUE(id,product,tenant_id,actor_id)
);
CREATE TABLE eternyx_intelligence_quota.attempts(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 principal_id uuid NOT NULL,
 product text NOT NULL,
 tenant_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 request_key uuid NOT NULL,
 reserved_at timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN ('reserved','claimed','uncertain')),
 fence uuid UNIQUE,
 cost_micro bigint CHECK(cost_micro IS NULL),
 FOREIGN KEY(principal_id,product,tenant_id,actor_id) REFERENCES eternyx_intelligence_quota.principals(id,product,tenant_id,actor_id),
 UNIQUE(principal_id,request_key),
 CHECK(state<>'claimed' OR fence IS NOT NULL),
 CHECK(state<>'reserved' OR fence IS NULL)
);
CREATE INDEX quota_attempt_time ON eternyx_intelligence_quota.attempts(reserved_at);
CREATE INDEX quota_attempt_tenant_time ON eternyx_intelligence_quota.attempts(tenant_id,reserved_at);
CREATE INDEX quota_attempt_state ON eternyx_intelligence_quota.attempts(state);
CREATE TABLE eternyx_intelligence_quota.events(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 attempt_id uuid NOT NULL REFERENCES eternyx_intelligence_quota.attempts(id),
 at timestamptz NOT NULL,
 kind text NOT NULL CHECK(kind IN ('reserved','claimed','uncertain'))
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['gate','principals','attempts','events'] LOOP
  EXECUTE format('ALTER TABLE eternyx_intelligence_quota.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE eternyx_intelligence_quota.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY owner_only ON eternyx_intelligence_quota.%I TO eternyx_intelligence_quota_owner USING (true) WITH CHECK (true)',t);
 END LOOP;
END $$;
-- Pure internal admission assessment. A successful decision is deliberately impossible:
-- enabling service identities and introducing a live mode require a later migration.
CREATE FUNCTION eternyx_intelligence_quota.assess_internal(p_principal uuid,p_key uuid,p_budget bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE g record; p record; t timestamptz; reason text;
BEGIN
 SELECT * INTO STRICT g FROM eternyx_intelligence_quota.gate WHERE singleton FOR UPDATE;
 t:=clock_timestamp();
 IF p_principal IS NULL OR p_key IS NULL OR p_budget IS DISTINCT FROM 0 THEN reason:='QUOTA_ADMISSION_DENIED';
 ELSIF t<g.last_at THEN reason:='QUOTA_CLOCK_DENIED';
 ELSE
  SELECT * INTO p FROM eternyx_intelligence_quota.principals WHERE id=p_principal AND enabled;
  IF NOT FOUND THEN reason:='QUOTA_PRINCIPAL_DENIED';
  ELSIF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE principal_id=p_principal AND request_key=p_key) THEN reason:='QUOTA_DUPLICATE_REQUEST';
  ELSIF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE state='uncertain') THEN reason:='QUOTA_RECONCILIATION_REQUIRED';
  ELSIF EXISTS(SELECT FROM eternyx_intelligence_quota.attempts WHERE state IN ('reserved','claimed')) THEN reason:='QUOTA_CONCURRENCY_LIMIT';
  ELSIF (SELECT count(*) FROM eternyx_intelligence_quota.attempts WHERE reserved_at>t-interval '24 hours')>=40 THEN reason:='QUOTA_DAY_LIMIT';
  ELSIF (SELECT count(*) FROM eternyx_intelligence_quota.attempts WHERE reserved_at>t-interval '60 seconds')>=10 THEN reason:='QUOTA_MINUTE_LIMIT';
  ELSIF (SELECT count(*) FROM eternyx_intelligence_quota.attempts WHERE tenant_id=p.tenant_id AND reserved_at>t-interval '24 hours')>=5 THEN reason:='QUOTA_TENANT_LIMIT';
  ELSE reason:='QUOTA_DORMANT';
  END IF;
 END IF;
 RETURN jsonb_build_object('allowed',false,'externalDispatch',false,'reason',reason,'costMicroUsd',NULL);
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_intelligence_quota FROM PUBLIC,anon,authenticated,service_role,authenticator;
-- Owner membership is retained by the restricted installer for reviewed maintenance.
-- No application role is granted membership or access.
RESET ROLE;
COMMIT;
