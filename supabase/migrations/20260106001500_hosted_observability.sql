-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-observability-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
CREATE SCHEMA eternyx_agent_observability;
REVOKE ALL ON SCHEMA eternyx_agent_observability FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_observability REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE eternyx_agent_observability.measurements (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  seq bigint NOT NULL CHECK (seq >= 1),
  at timestamptz NOT NULL,
  slo_id text NOT NULL CHECK (slo_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  value double precision NOT NULL,
  ok boolean NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, actor_id, seq)
);
CREATE INDEX observability_measurements_slo ON eternyx_agent_observability.measurements(tenant_id, actor_id, slo_id, at DESC);

CREATE TABLE eternyx_agent_observability.incidents (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  severity text NOT NULL CHECK (severity IN ('sev1','sev2','sev3','sev4')),
  slo_id text NOT NULL CHECK (slo_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  state text NOT NULL CHECK (state IN ('declared','acknowledged','mitigated','resolved')),
  declared_at timestamptz NOT NULL,
  acknowledged_at timestamptz,
  mitigated_at timestamptz,
  resolved_at timestamptz,
  resolution_measurement_seq bigint
);
CREATE INDEX observability_incidents_tenant ON eternyx_agent_observability.incidents(tenant_id, actor_id, declared_at DESC);

CREATE TABLE eternyx_agent_observability.incident_events (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  seq bigint NOT NULL CHECK (seq >= 1),
  at timestamptz NOT NULL,
  incident_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('declared','acknowledged','mitigated','noted','resolved')),
  actor text NOT NULL CHECK (actor ~ '^[A-Za-z0-9._:-]{1,128}$'),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, actor_id, seq)
);

CREATE TABLE eternyx_agent_observability.observability_meta (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  head_hash text NOT NULL DEFAULT repeat('0', 64) CHECK (head_hash ~ '^[0-9a-f]{64}$'),
  event_count bigint NOT NULL DEFAULT 0 CHECK (event_count >= 0),
  PRIMARY KEY (tenant_id, actor_id)
);

CREATE POLICY observability_scope ON eternyx_agent_observability.measurements
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));
CREATE POLICY observability_scope ON eternyx_agent_observability.incidents
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));
CREATE POLICY observability_scope ON eternyx_agent_observability.incident_events
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));
CREATE POLICY observability_scope ON eternyx_agent_observability.observability_meta
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));

ALTER TABLE eternyx_agent_observability.measurements ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.measurements FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.incidents FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.incident_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.incident_events FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.observability_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_observability.observability_meta FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_observability FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION eternyx_agent_observability.deny_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$ BEGIN RAISE EXCEPTION 'OBSERVABILITY_APPEND_ONLY'; END $$;
CREATE TRIGGER observability_event_no_update BEFORE UPDATE ON eternyx_agent_observability.incident_events
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_observability.deny_mutation();
CREATE TRIGGER observability_event_no_delete BEFORE DELETE ON eternyx_agent_observability.incident_events
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_observability.deny_mutation();

CREATE FUNCTION eternyx_agent_observability.digest(p_value jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to(p_value::text,'UTF8')),'hex') $$;

CREATE FUNCTION eternyx_agent_observability.entry_hash(p_seq bigint,p_at timestamptz,p_incident uuid,p_kind text,p_actor text,p_payload_hash text,p_prev_hash text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to('incident-v1'||chr(1)||p_seq||chr(1)||p_at::text||chr(1)||p_incident::text||chr(1)||p_kind||chr(1)||p_actor||chr(1)||p_payload_hash||chr(1)||p_prev_hash,'UTF8')),'hex') $$;

CREATE FUNCTION eternyx_agent_observability.record_measurement(p_tenant text,p_actor text,p_slo text,p_value double precision,p_ok boolean,p_detail jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE nseq bigint; ts timestamptz:=clock_timestamp();
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_MEASUREMENT_TENANT'; END IF;
  IF p_actor IS NULL OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_MEASUREMENT_ACTOR'; END IF;
  IF p_slo IS NULL OR p_slo !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_MEASUREMENT_SLO'; END IF;
  IF p_value IS NULL OR p_value <> p_value THEN RAISE EXCEPTION 'INVALID_MEASUREMENT_VALUE'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-observability:'||p_tenant||':'||p_actor,0));
  SELECT coalesce(max(seq),0)+1 INTO nseq FROM eternyx_agent_observability.measurements WHERE tenant_id=p_tenant AND actor_id=p_actor;
  INSERT INTO eternyx_agent_observability.measurements(tenant_id,actor_id,seq,at,slo_id,value,ok,detail)
    VALUES (p_tenant,p_actor,nseq,ts,p_slo,p_value,p_ok,coalesce(p_detail,'{}'::jsonb));
  RETURN jsonb_build_object('seq',nseq,'at',ts,'sloId',p_slo,'value',p_value,'ok',p_ok);
END $$;

CREATE FUNCTION eternyx_agent_observability.latest_measurement(p_tenant text,p_actor text,p_slo text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT to_jsonb(m) FROM eternyx_agent_observability.measurements m
 WHERE m.tenant_id=p_tenant AND m.actor_id=p_actor AND m.slo_id=p_slo ORDER BY m.seq DESC LIMIT 1 $$;

CREATE FUNCTION eternyx_agent_observability.append_event(p_tenant text,p_actor text,p_incident uuid,p_kind text,p_actor_name text,p_detail jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE nseq bigint; ts timestamptz:=clock_timestamp(); prev text; ph text; eh text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-observability:'||p_tenant||':'||p_actor,0));
  INSERT INTO eternyx_agent_observability.observability_meta(tenant_id,actor_id) VALUES (p_tenant,p_actor)
    ON CONFLICT (tenant_id,actor_id) DO NOTHING;
  SELECT head_hash INTO prev FROM eternyx_agent_observability.observability_meta WHERE tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  SELECT coalesce(max(seq),0)+1 INTO nseq FROM eternyx_agent_observability.incident_events WHERE tenant_id=p_tenant AND actor_id=p_actor;
  ph:=eternyx_agent_observability.digest(coalesce(p_detail,'{}'::jsonb));
  eh:=eternyx_agent_observability.entry_hash(nseq,ts,p_incident,p_kind,p_actor_name,ph,prev);
  INSERT INTO eternyx_agent_observability.incident_events(tenant_id,actor_id,seq,at,incident_id,kind,actor,detail,payload_hash,prev_hash,entry_hash)
    VALUES (p_tenant,p_actor,nseq,ts,p_incident,p_kind,p_actor_name,coalesce(p_detail,'{}'::jsonb),ph,prev,eh);
  UPDATE eternyx_agent_observability.observability_meta SET head_hash=eh,event_count=event_count+1 WHERE tenant_id=p_tenant AND actor_id=p_actor;
  RETURN jsonb_build_object('seq',nseq,'at',ts,'kind',p_kind,'entryHash',eh);
END $$;

CREATE FUNCTION eternyx_agent_observability.declare_incident(p_tenant text,p_actor text,p_id uuid,p_title text,p_severity text,p_slo text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE ts timestamptz:=clock_timestamp();
BEGIN
  IF p_severity NOT IN ('sev1','sev2','sev3','sev4') THEN RAISE EXCEPTION 'INVALID_INCIDENT_SEVERITY'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-observability:'||p_tenant||':'||p_actor,0));
  INSERT INTO eternyx_agent_observability.incidents(id,tenant_id,actor_id,title,severity,slo_id,state,declared_at)
    VALUES (p_id,p_tenant,p_actor,p_title,p_severity,p_slo,'declared',ts);
  PERFORM eternyx_agent_observability.append_event(p_tenant,p_actor,p_id,'declared',p_actor,
    jsonb_build_object('title',p_title,'severity',p_severity,'sloId',p_slo));
  RETURN jsonb_build_object('id',p_id,'title',p_title,'severity',p_severity,'sloId',p_slo,'state','declared','declaredAt',ts);
END $$;

CREATE FUNCTION eternyx_agent_observability.acknowledge_incident(p_tenant text,p_actor text,p_id uuid,p_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE current eternyx_agent_observability.incidents%ROWTYPE; ts timestamptz:=clock_timestamp();
BEGIN
  SELECT * INTO current FROM eternyx_agent_observability.incidents WHERE id=p_id AND tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INCIDENT_NOT_FOUND'; END IF;
  IF current.state<>'declared' THEN RAISE EXCEPTION 'INCIDENT_NOT_ACKNOWLEDGABLE'; END IF;
  UPDATE eternyx_agent_observability.incidents SET state='acknowledged',acknowledged_at=ts WHERE id=p_id;
  PERFORM eternyx_agent_observability.append_event(p_tenant,p_actor,p_id,'acknowledged',p_by,jsonb_build_object('previousState',current.state));
  RETURN jsonb_build_object('id',p_id,'state','acknowledged','acknowledgedAt',ts);
END $$;

CREATE FUNCTION eternyx_agent_observability.mitigate_incident(p_tenant text,p_actor text,p_id uuid,p_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE current eternyx_agent_observability.incidents%ROWTYPE; ts timestamptz:=clock_timestamp();
BEGIN
  SELECT * INTO current FROM eternyx_agent_observability.incidents WHERE id=p_id AND tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INCIDENT_NOT_FOUND'; END IF;
  IF current.state NOT IN ('declared','acknowledged') THEN RAISE EXCEPTION 'INCIDENT_NOT_MITIGABLE'; END IF;
  UPDATE eternyx_agent_observability.incidents SET state='mitigated',mitigated_at=ts WHERE id=p_id;
  PERFORM eternyx_agent_observability.append_event(p_tenant,p_actor,p_id,'mitigated',p_by,jsonb_build_object('previousState',current.state));
  RETURN jsonb_build_object('id',p_id,'state','mitigated','mitigatedAt',ts);
END $$;

CREATE FUNCTION eternyx_agent_observability.note_incident(p_tenant text,p_actor text,p_id uuid,p_by text,p_detail text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE current eternyx_agent_observability.incidents%ROWTYPE;
BEGIN
  SELECT * INTO current FROM eternyx_agent_observability.incidents WHERE id=p_id AND tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INCIDENT_NOT_FOUND'; END IF;
  IF current.state='resolved' THEN RAISE EXCEPTION 'INCIDENT_ALREADY_RESOLVED'; END IF;
  RETURN eternyx_agent_observability.append_event(p_tenant,p_actor,p_id,'noted',p_by,jsonb_build_object('detail',p_detail));
END $$;

CREATE FUNCTION eternyx_agent_observability.resolve_incident(p_tenant text,p_actor text,p_id uuid,p_by text,p_measurement_seq bigint,p_window_ms bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE current eternyx_agent_observability.incidents%ROWTYPE; latest record; ts timestamptz:=clock_timestamp();
BEGIN
  SELECT * INTO current FROM eternyx_agent_observability.incidents WHERE id=p_id AND tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'INCIDENT_NOT_FOUND'; END IF;
  IF current.state='resolved' THEN RAISE EXCEPTION 'INCIDENT_ALREADY_RESOLVED'; END IF;
  IF current.state='declared' THEN RAISE EXCEPTION 'INCIDENT_NOT_ACKNOWLEDGED'; END IF;
  SELECT * INTO latest FROM eternyx_agent_observability.measurements
   WHERE tenant_id=p_tenant AND actor_id=p_actor AND slo_id=current.slo_id ORDER BY seq DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'INCIDENT_RESOLUTION_UNVERIFIED'; END IF;
  IF latest.at < clock_timestamp() - make_interval(secs=>p_window_ms/1000.0) THEN RAISE EXCEPTION 'INCIDENT_RESOLUTION_STALE'; END IF;
  IF latest.ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'INCIDENT_RESOLUTION_UNVERIFIED'; END IF;
  IF p_measurement_seq IS NOT NULL AND p_measurement_seq <> latest.seq THEN RAISE EXCEPTION 'INCIDENT_RESOLUTION_UNVERIFIED'; END IF;
  UPDATE eternyx_agent_observability.incidents SET state='resolved',resolved_at=ts,resolution_measurement_seq=latest.seq WHERE id=p_id;
  PERFORM eternyx_agent_observability.append_event(p_tenant,p_actor,p_id,'resolved',p_by,
    jsonb_build_object('measurementSeq',latest.seq,'value',latest.value));
  RETURN jsonb_build_object('id',p_id,'state','resolved','resolvedAt',ts,'measurementSeq',latest.seq);
END $$;

CREATE FUNCTION eternyx_agent_observability.list_incidents(p_tenant text,p_actor text,p_state text,p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.declared_at DESC),'[]'::jsonb)
 FROM eternyx_agent_observability.incidents i
 WHERE i.tenant_id=p_tenant AND i.actor_id=p_actor AND (p_state IS NULL OR i.state=p_state)
 LIMIT p_limit $$;

CREATE FUNCTION eternyx_agent_observability.incident_timeline(p_tenant text,p_actor text,p_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.seq),'[]'::jsonb)
 FROM eternyx_agent_observability.incident_events e
 WHERE e.tenant_id=p_tenant AND e.actor_id=p_actor AND e.incident_id=p_id LIMIT p_limit $$;

CREATE FUNCTION eternyx_agent_observability.verify_chain(p_tenant text,p_actor text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE r record; prev text:='0000000000000000000000000000000000000000000000000000000000000000'; n bigint:=0;
BEGIN
  FOR r IN SELECT * FROM eternyx_agent_observability.incident_events WHERE tenant_id=p_tenant AND actor_id=p_actor ORDER BY seq LOOP
    n:=r.seq;
    IF eternyx_agent_observability.digest(r.detail) IS DISTINCT FROM r.payload_hash THEN
      RETURN jsonb_build_object('valid',false,'brokenAt',r.seq,'reason','PAYLOAD_HASH_MISMATCH','entries',n); END IF;
    IF r.prev_hash IS DISTINCT FROM prev THEN
      RETURN jsonb_build_object('valid',false,'brokenAt',r.seq,'reason','PREV_HASH_MISMATCH','entries',n); END IF;
    IF eternyx_agent_observability.entry_hash(r.seq,r.at,r.incident_id,r.kind,r.actor,r.payload_hash,r.prev_hash) IS DISTINCT FROM r.entry_hash THEN
      RETURN jsonb_build_object('valid',false,'brokenAt',r.seq,'reason','ENTRY_HASH_MISMATCH','entries',n); END IF;
    prev:=r.entry_hash;
  END LOOP;
  IF EXISTS (SELECT 1 FROM eternyx_agent_observability.observability_meta WHERE tenant_id=p_tenant AND actor_id=p_actor AND head_hash IS DISTINCT FROM prev) THEN
    RETURN jsonb_build_object('valid',false,'brokenAt',n+1,'reason','HEAD_HASH_MISMATCH','entries',n); END IF;
  RETURN jsonb_build_object('valid',true,'brokenAt',null,'reason',null,'entries',n,'headHash',prev);
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_observability FROM PUBLIC, anon, authenticated, service_role;
