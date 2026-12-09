-- Dormant shared quota candidate, disposable PG17 rehearsal ONLY.
-- Requires separately created NOLOGIN rehearsal owner; never a Supabase migration.
BEGIN;
SET LOCAL ROLE eternyx_quota_rehearsal_owner;
CREATE SCHEMA eternyx_quota_rehearsal;
REVOKE ALL ON SCHEMA eternyx_quota_rehearsal FROM PUBLIC,anon,authenticated,service_role,eternyx_quota_rehearsal_agent,eternyx_quota_rehearsal_universe,eternyx_quota_rehearsal_reviewer;
CREATE TABLE eternyx_quota_rehearsal.gate(
 singleton boolean PRIMARY KEY CHECK(singleton), last_at timestamptz NOT NULL
);
INSERT INTO eternyx_quota_rehearsal.gate VALUES(true,'-infinity');
CREATE TABLE eternyx_quota_rehearsal.attempts(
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
CREATE INDEX quota_attempt_time ON eternyx_quota_rehearsal.attempts(reserved_at);
CREATE INDEX quota_attempt_state ON eternyx_quota_rehearsal.attempts(state);
CREATE TABLE eternyx_quota_rehearsal.events(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 attempt_id uuid NOT NULL REFERENCES eternyx_quota_rehearsal.attempts(id),
 at timestamptz NOT NULL,
 kind text NOT NULL CHECK(kind IN ('reserved','claimed','settled','uncertain','reconciled')),
 evidence_id uuid,
 CHECK((kind='reconciled')=(evidence_id IS NOT NULL))
);
-- Forced RLS with an explicit owner-only policy. No public or service role access.
ALTER TABLE eternyx_quota_rehearsal.gate ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_quota_rehearsal.gate FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_quota_rehearsal.attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_quota_rehearsal.attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_quota_rehearsal.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_quota_rehearsal.events FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_gate ON eternyx_quota_rehearsal.gate TO eternyx_quota_rehearsal_owner USING(true) WITH CHECK(true);
CREATE POLICY owner_attempt ON eternyx_quota_rehearsal.attempts TO eternyx_quota_rehearsal_owner USING(true) WITH CHECK(true);
CREATE POLICY owner_event ON eternyx_quota_rehearsal.events TO eternyx_quota_rehearsal_owner USING(true) WITH CHECK(true);

-- All state transitions serialize on this single row, including recovery.
-- Read time AFTER obtaining the lock. Explicit time is for owner-only CI vectors.
CREATE FUNCTION eternyx_quota_rehearsal.lock_time(p_at timestamptz DEFAULT NULL)
RETURNS timestamptz LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE prior timestamptz; t timestamptz;
BEGIN
 SELECT last_at INTO STRICT prior FROM eternyx_quota_rehearsal.gate WHERE singleton FOR UPDATE;
 t:=coalesce(p_at,clock_timestamp());
 IF NOT isfinite(t) OR t<prior THEN RAISE EXCEPTION 'QUOTA_CLOCK_DENIED'; END IF;
 UPDATE eternyx_quota_rehearsal.gate SET last_at=t WHERE singleton;
 RETURN t;
END $$;

CREATE FUNCTION eternyx_quota_rehearsal.reserve_internal(p_product text,p_key text,p_cost bigint,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; a uuid;
BEGIN
 IF p_product IS NULL OR p_product NOT IN ('agent','universe') OR p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{1,64}$' OR p_cost IS DISTINCT FROM 0 THEN
  RAISE EXCEPTION 'QUOTA_ADMISSION_DENIED';
 END IF;
 t:=eternyx_quota_rehearsal.lock_time(p_at);
 IF EXISTS(SELECT FROM eternyx_quota_rehearsal.attempts WHERE request_key=p_key) THEN RAISE EXCEPTION 'QUOTA_DUPLICATE_REQUEST'; END IF;
 IF EXISTS(SELECT FROM eternyx_quota_rehearsal.attempts WHERE state='uncertain') THEN RAISE EXCEPTION 'QUOTA_RECONCILIATION_REQUIRED'; END IF;
 IF EXISTS(SELECT FROM eternyx_quota_rehearsal.attempts WHERE state IN ('reserved','claimed')) THEN RAISE EXCEPTION 'QUOTA_CONCURRENCY_LIMIT'; END IF;
 IF (SELECT count(*) FROM eternyx_quota_rehearsal.attempts WHERE reserved_at>t-interval '24 hours')>=40 THEN RAISE EXCEPTION 'QUOTA_DAY_LIMIT'; END IF;
 IF (SELECT count(*) FROM eternyx_quota_rehearsal.attempts WHERE reserved_at>t-interval '60 seconds')>=10 THEN RAISE EXCEPTION 'QUOTA_MINUTE_LIMIT'; END IF;
 INSERT INTO eternyx_quota_rehearsal.attempts(request_key,product,reserved_at,state) VALUES(p_key,p_product,t,'reserved') RETURNING id INTO a;
 INSERT INTO eternyx_quota_rehearsal.events(attempt_id,at,kind) VALUES(a,t,'reserved');
 RETURN jsonb_build_object('attemptId',a,'state','reserved','externalDispatch',false,'costMicroUsd',NULL);
END $$;

CREATE FUNCTION eternyx_quota_rehearsal.claim_internal(p_product text,p_id uuid,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; f uuid;
BEGIN
 t:=eternyx_quota_rehearsal.lock_time(p_at);
 UPDATE eternyx_quota_rehearsal.attempts SET state='claimed',fence=pg_catalog.gen_random_uuid()
 WHERE id=p_id AND product=p_product AND state='reserved' RETURNING fence INTO f;
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_RESERVED'; END IF;
 INSERT INTO eternyx_quota_rehearsal.events(attempt_id,at,kind) VALUES(p_id,t,'claimed');
 RETURN jsonb_build_object('attemptId',p_id,'state','claimed','fence',f,'externalDispatch',false);
END $$;

CREATE FUNCTION eternyx_quota_rehearsal.finish_internal(p_product text,p_id uuid,p_fence uuid,p_outcome text,p_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz; s text;
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('synthetic-zero','uncertain') THEN RAISE EXCEPTION 'QUOTA_OUTCOME_DENIED'; END IF;
 t:=eternyx_quota_rehearsal.lock_time(p_at);
 s:=CASE WHEN p_outcome='synthetic-zero' THEN 'settled' ELSE 'uncertain' END;
 UPDATE eternyx_quota_rehearsal.attempts SET state=s,cost_micro=CASE WHEN s='settled' THEN 0 ELSE NULL END
 WHERE id=p_id AND product=p_product AND state='claimed' AND fence=p_fence;
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_FENCE_DENIED'; END IF;
 INSERT INTO eternyx_quota_rehearsal.events(attempt_id,at,kind) VALUES(p_id,t,s);
 RETURN jsonb_build_object('attemptId',p_id,'state',s,'externalDispatch',false,'costMicroUsd',CASE WHEN s='settled' THEN 0 ELSE NULL END);
END $$;

CREATE FUNCTION eternyx_quota_rehearsal.recover_internal(p_id uuid,p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz;
BEGIN
 t:=eternyx_quota_rehearsal.lock_time(p_at);
 UPDATE eternyx_quota_rehearsal.attempts SET state='uncertain' WHERE id=p_id AND state IN ('reserved','claimed');
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_INTERRUPTED'; END IF;
 INSERT INTO eternyx_quota_rehearsal.events(attempt_id,at,kind) VALUES(p_id,t,'uncertain');
END $$;
CREATE FUNCTION eternyx_quota_rehearsal.reconcile_internal(p_id uuid,p_evidence uuid,p_at timestamptz DEFAULT NULL)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog AS $$
DECLARE t timestamptz;
BEGIN
 IF p_evidence IS NULL THEN RAISE EXCEPTION 'QUOTA_EVIDENCE_REQUIRED'; END IF;
 t:=eternyx_quota_rehearsal.lock_time(p_at);
 UPDATE eternyx_quota_rehearsal.attempts SET state='reconciled',cost_micro=0 WHERE id=p_id AND state='uncertain';
 IF NOT FOUND THEN RAISE EXCEPTION 'QUOTA_NOT_UNCERTAIN'; END IF;
 INSERT INTO eternyx_quota_rehearsal.events(attempt_id,at,kind,evidence_id) VALUES(p_id,t,'reconciled',p_evidence);
END $$;

-- Prospective service surfaces, fixed synthetic product identity. Owner is
-- NOLOGIN, non-superuser, no BYPASSRLS. No wrapper grants in this candidate.
CREATE FUNCTION eternyx_quota_rehearsal.agent_reserve(p_key text,p_cost bigint)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.reserve_internal('agent',p_key,p_cost) $$;
CREATE FUNCTION eternyx_quota_rehearsal.universe_reserve(p_key text,p_cost bigint)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.reserve_internal('universe',p_key,p_cost) $$;
CREATE FUNCTION eternyx_quota_rehearsal.agent_claim(p_id uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.claim_internal('agent',p_id) $$;
CREATE FUNCTION eternyx_quota_rehearsal.universe_claim(p_id uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.claim_internal('universe',p_id) $$;
CREATE FUNCTION eternyx_quota_rehearsal.agent_finish(p_id uuid,p_fence uuid,p_outcome text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.finish_internal('agent',p_id,p_fence,p_outcome) $$;
CREATE FUNCTION eternyx_quota_rehearsal.universe_finish(p_id uuid,p_fence uuid,p_outcome text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.finish_internal('universe',p_id,p_fence,p_outcome) $$;
CREATE FUNCTION eternyx_quota_rehearsal.reviewer_recover(p_id uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.recover_internal(p_id) $$;
CREATE FUNCTION eternyx_quota_rehearsal.reviewer_reconcile_synthetic(p_id uuid,p_evidence uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT eternyx_quota_rehearsal.reconcile_internal(p_id,p_evidence) $$;

REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_quota_rehearsal FROM PUBLIC,anon,authenticated,service_role,eternyx_quota_rehearsal_agent,eternyx_quota_rehearsal_universe,eternyx_quota_rehearsal_reviewer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_quota_rehearsal FROM PUBLIC,anon,authenticated,service_role,eternyx_quota_rehearsal_agent,eternyx_quota_rehearsal_universe,eternyx_quota_rehearsal_reviewer;
COMMIT;
