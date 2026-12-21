-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-watch-state-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
CREATE SCHEMA eternyx_agent_watch;
REVOKE ALL ON SCHEMA eternyx_agent_watch FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_watch REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE eternyx_agent_watch.fault_state (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  slo_id text NOT NULL CHECK (slo_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  cause_code text NOT NULL CHECK (cause_code ~ '^[A-Za-z0-9._:-]{1,128}$'),
  state text NOT NULL CHECK (state IN ('firing','paged')),
  occurrences bigint NOT NULL DEFAULT 0 CHECK (occurrences >= 0),
  pages_sent bigint NOT NULL DEFAULT 0 CHECK (pages_sent >= 0),
  attempts bigint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  first_seen_at timestamptz NOT NULL,
  last_paged_at timestamptz,
  last_attempt_at timestamptz,
  next_attempt_at timestamptz,
  incident_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, actor_id, slo_id, cause_code)
);
CREATE INDEX watch_fault_state_updated ON eternyx_agent_watch.fault_state(tenant_id, actor_id, updated_at);

CREATE POLICY watch_scope ON eternyx_agent_watch.fault_state
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));

ALTER TABLE eternyx_agent_watch.fault_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_watch.fault_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_watch FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION eternyx_agent_watch.load_state(p_tenant text,p_actor text,p_slo text,p_cause text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT to_jsonb(f) FROM eternyx_agent_watch.fault_state f
 WHERE f.tenant_id=p_tenant AND f.actor_id=p_actor AND f.slo_id=p_slo AND f.cause_code=p_cause $$;

CREATE FUNCTION eternyx_agent_watch.list_state(p_tenant text,p_actor text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.slo_id, f.cause_code), '[]'::jsonb)
 FROM eternyx_agent_watch.fault_state f WHERE f.tenant_id=p_tenant AND f.actor_id=p_actor $$;

CREATE FUNCTION eternyx_agent_watch.save_state(
  p_tenant text,p_actor text,p_slo text,p_cause text,p_state text,
  p_occurrences bigint,p_pages bigint,p_attempts bigint,
  p_first_seen bigint,p_last_paged bigint,p_last_attempt bigint,p_next_attempt bigint,p_incident uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE row_out jsonb;
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_WATCH_TENANT'; END IF;
  IF p_actor IS NULL OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_WATCH_ACTOR'; END IF;
  IF p_slo IS NULL OR p_slo !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_WATCH_SLO'; END IF;
  IF p_cause IS NULL OR p_cause !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_WATCH_CAUSE'; END IF;
  IF p_state NOT IN ('firing','paged') THEN RAISE EXCEPTION 'INVALID_WATCH_STATE'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-watch:'||p_tenant||':'||p_actor,0));
  INSERT INTO eternyx_agent_watch.fault_state(
    tenant_id,actor_id,slo_id,cause_code,state,occurrences,pages_sent,attempts,
    first_seen_at,last_paged_at,last_attempt_at,next_attempt_at,incident_id,updated_at)
  VALUES (p_tenant,p_actor,p_slo,p_cause,p_state,p_occurrences,p_pages,p_attempts,
    to_timestamp(p_first_seen/1000.0),
    CASE WHEN p_last_paged IS NULL THEN NULL ELSE to_timestamp(p_last_paged/1000.0) END,
    CASE WHEN p_last_attempt IS NULL THEN NULL ELSE to_timestamp(p_last_attempt/1000.0) END,
    CASE WHEN p_next_attempt IS NULL THEN NULL ELSE to_timestamp(p_next_attempt/1000.0) END,
    p_incident, now())
  ON CONFLICT (tenant_id,actor_id,slo_id,cause_code) DO UPDATE SET
    state=EXCLUDED.state,
    occurrences=EXCLUDED.occurrences,
    pages_sent=EXCLUDED.pages_sent,
    attempts=EXCLUDED.attempts,
    first_seen_at=EXCLUDED.first_seen_at,
    last_paged_at=EXCLUDED.last_paged_at,
    last_attempt_at=EXCLUDED.last_attempt_at,
    next_attempt_at=EXCLUDED.next_attempt_at,
    incident_id=EXCLUDED.incident_id,
    updated_at=now();
  SELECT to_jsonb(f) INTO row_out FROM eternyx_agent_watch.fault_state f
   WHERE f.tenant_id=p_tenant AND f.actor_id=p_actor AND f.slo_id=p_slo AND f.cause_code=p_cause;
  RETURN row_out;
END $$;

CREATE FUNCTION eternyx_agent_watch.clear_state(p_tenant text,p_actor text,p_slo text,p_cause text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE removed integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-watch:'||p_tenant||':'||p_actor,0));
  DELETE FROM eternyx_agent_watch.fault_state f
   WHERE f.tenant_id=p_tenant AND f.actor_id=p_actor AND f.slo_id=p_slo AND f.cause_code=p_cause;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed > 0;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_watch FROM PUBLIC, anon, authenticated, service_role;
