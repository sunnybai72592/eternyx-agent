-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-failure-trace-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
CREATE SCHEMA eternyx_agent_trace;
REVOKE ALL ON SCHEMA eternyx_agent_trace FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_trace REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE eternyx_agent_trace.meta (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  span_head_hash text NOT NULL DEFAULT repeat('0', 64) CHECK (span_head_hash ~ '^[0-9a-f]{64}$'),
  end_head_hash text NOT NULL DEFAULT repeat('0', 64) CHECK (end_head_hash ~ '^[0-9a-f]{64}$'),
  span_count bigint NOT NULL DEFAULT 0 CHECK (span_count >= 0),
  end_count bigint NOT NULL DEFAULT 0 CHECK (end_count >= 0),
  PRIMARY KEY (tenant_id, actor_id)
);

CREATE TABLE eternyx_agent_trace.spans (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  seq bigint NOT NULL CHECK (seq >= 1),
  span_id uuid NOT NULL,
  trace_id text NOT NULL CHECK (trace_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  parent_id uuid,
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9._:-]{1,128}$'),
  subsystem text NOT NULL CHECK (subsystem ~ '^[A-Za-z0-9._:-]{1,128}$'),
  at timestamptz NOT NULL,
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, actor_id, seq),
  UNIQUE (tenant_id, actor_id, span_id),
  UNIQUE (tenant_id, actor_id, trace_id, seq)
);
CREATE INDEX trace_spans ON eternyx_agent_trace.spans(tenant_id, actor_id, trace_id, seq);

CREATE TABLE eternyx_agent_trace.span_ends (
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  seq bigint NOT NULL CHECK (seq >= 1),
  span_id uuid NOT NULL,
  at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('ok','error')),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Za-z0-9._:-]{1,128}$'),
  detail text CHECK (detail IS NULL OR length(detail) <= 256),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, actor_id, seq),
  UNIQUE (tenant_id, actor_id, span_id),
  FOREIGN KEY (tenant_id, actor_id, span_id) REFERENCES eternyx_agent_trace.spans(tenant_id, actor_id, span_id)
);
CREATE INDEX trace_span_ends ON eternyx_agent_trace.span_ends(tenant_id, actor_id, span_id, seq);

CREATE POLICY trace_scope ON eternyx_agent_trace.meta
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));
CREATE POLICY trace_scope ON eternyx_agent_trace.spans
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));
CREATE POLICY trace_scope ON eternyx_agent_trace.span_ends
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '') AND actor_id = nullif(current_setting('app.actor_id', true), ''));

ALTER TABLE eternyx_agent_trace.meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_trace.spans ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_trace.span_ends ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_trace.meta FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_trace.spans FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_trace.span_ends FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_trace FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION eternyx_agent_trace.deny_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$ BEGIN RAISE EXCEPTION 'FAILURE_TRACE_APPEND_ONLY'; END $$;
CREATE TRIGGER trace_span_no_update BEFORE UPDATE ON eternyx_agent_trace.spans
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_trace.deny_mutation();
CREATE TRIGGER trace_span_no_delete BEFORE DELETE ON eternyx_agent_trace.spans
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_trace.deny_mutation();
CREATE TRIGGER trace_end_no_update BEFORE UPDATE ON eternyx_agent_trace.span_ends
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_trace.deny_mutation();
CREATE TRIGGER trace_end_no_delete BEFORE DELETE ON eternyx_agent_trace.span_ends
  FOR EACH ROW EXECUTE FUNCTION eternyx_agent_trace.deny_mutation();

CREATE FUNCTION eternyx_agent_trace.span_hash(p_seq bigint,p_at timestamptz,p_span_id uuid,p_trace_id text,p_parent_id uuid,p_name text,p_subsystem text,p_prev_hash text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to('failure-trace-v1'||chr(1)||p_seq||chr(1)||p_at::text||chr(1)||p_span_id::text||chr(1)||p_trace_id||chr(1)||coalesce(p_parent_id::text,'')||chr(1)||p_name||chr(1)||p_subsystem||chr(1)||p_prev_hash,'UTF8')),'hex') $$;

CREATE FUNCTION eternyx_agent_trace.end_hash(p_seq bigint,p_at timestamptz,p_span_id uuid,p_status text,p_error_code text,p_detail text,p_prev_hash text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to('failure-trace-end-v1'||chr(1)||p_seq||chr(1)||p_at::text||chr(1)||p_span_id::text||chr(1)||p_status||chr(1)||coalesce(p_error_code,'')||chr(1)||coalesce(p_detail,'')||chr(1)||p_prev_hash,'UTF8')),'hex') $$;

CREATE FUNCTION eternyx_agent_trace.append_span(p_tenant text,p_actor text,p_span_id uuid,p_trace_id text,p_parent_id uuid,p_name text,p_subsystem text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE nseq bigint; ts timestamptz:=clock_timestamp(); prev text; eh text;
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_TRACE_TENANT'; END IF;
  IF p_actor IS NULL OR p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_TRACE_ACTOR'; END IF;
  IF p_trace_id IS NULL OR p_trace_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_TRACE_ID'; END IF;
  IF p_name IS NULL OR p_name !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_SPAN_NAME'; END IF;
  IF p_subsystem IS NULL OR p_subsystem !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RAISE EXCEPTION 'INVALID_SPAN_SUBSYSTEM'; END IF;
  INSERT INTO eternyx_agent_trace.meta(tenant_id,actor_id) VALUES (p_tenant,p_actor)
    ON CONFLICT (tenant_id,actor_id) DO NOTHING;
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-trace:'||p_tenant||':'||p_actor,0));
  SELECT span_head_hash INTO prev FROM eternyx_agent_trace.meta WHERE tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  SELECT coalesce(max(seq),0)+1 INTO nseq FROM eternyx_agent_trace.spans WHERE tenant_id=p_tenant AND actor_id=p_actor;
  IF p_parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM eternyx_agent_trace.spans WHERE tenant_id=p_tenant AND actor_id=p_actor AND span_id=p_parent_id) THEN RAISE EXCEPTION 'SPAN_PARENT_NOT_FOUND'; END IF;
  eh:=eternyx_agent_trace.span_hash(nseq,ts,p_span_id,p_trace_id,p_parent_id,p_name,p_subsystem,prev);
  INSERT INTO eternyx_agent_trace.spans(tenant_id,actor_id,seq,span_id,trace_id,parent_id,name,subsystem,at,prev_hash,entry_hash)
    VALUES (p_tenant,p_actor,nseq,p_span_id,p_trace_id,p_parent_id,p_name,p_subsystem,ts,prev,eh);
  UPDATE eternyx_agent_trace.meta SET span_head_hash=eh,span_count=span_count+1 WHERE tenant_id=p_tenant AND actor_id=p_actor;
  RETURN jsonb_build_object('spanId',p_span_id,'traceId',p_trace_id,'parentId',p_parent_id,'name',p_name,'subsystem',p_subsystem,'at',ts,'seq',nseq);
END $$;

CREATE FUNCTION eternyx_agent_trace.append_end(p_tenant text,p_actor text,p_span_id uuid,p_status text,p_error_code text,p_detail text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE nseq bigint; ts timestamptz:=clock_timestamp(); prev text; eh text; s eternyx_agent_trace.spans%ROWTYPE;
BEGIN
  IF p_status NOT IN ('ok','error') THEN RAISE EXCEPTION 'INVALID_SPAN_STATUS'; END IF;
  IF p_status='error' AND (p_error_code IS NULL OR p_error_code !~ '^[A-Za-z0-9._:-]{1,128}$') THEN RAISE EXCEPTION 'INVALID_SPAN_ERROR_CODE'; END IF;
  IF p_status='ok' AND p_error_code IS NOT NULL THEN RAISE EXCEPTION 'INVALID_SPAN_ERROR_CODE'; END IF;
  IF p_detail IS NOT NULL AND length(p_detail)>256 THEN RAISE EXCEPTION 'INVALID_SPAN_DETAIL'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('eternyx-trace:'||p_tenant||':'||p_actor,0));
  SELECT * INTO s FROM eternyx_agent_trace.spans WHERE tenant_id=p_tenant AND actor_id=p_actor AND span_id=p_span_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'SPAN_NOT_FOUND'; END IF;
  IF EXISTS (SELECT 1 FROM eternyx_agent_trace.span_ends WHERE tenant_id=p_tenant AND actor_id=p_actor AND span_id=p_span_id) THEN RAISE EXCEPTION 'SPAN_ALREADY_ENDED'; END IF;
  SELECT end_head_hash INTO prev FROM eternyx_agent_trace.meta WHERE tenant_id=p_tenant AND actor_id=p_actor FOR UPDATE;
  SELECT coalesce(max(seq),0)+1 INTO nseq FROM eternyx_agent_trace.span_ends WHERE tenant_id=p_tenant AND actor_id=p_actor;
  eh:=eternyx_agent_trace.end_hash(nseq,ts,p_span_id,p_status,p_error_code,p_detail,prev);
  INSERT INTO eternyx_agent_trace.span_ends(tenant_id,actor_id,seq,span_id,at,status,error_code,detail,prev_hash,entry_hash)
    VALUES (p_tenant,p_actor,nseq,p_span_id,ts,p_status,p_error_code,p_detail,prev,eh);
  UPDATE eternyx_agent_trace.meta SET end_head_hash=eh,end_count=end_count+1 WHERE tenant_id=p_tenant AND actor_id=p_actor;
  RETURN jsonb_build_object('spanId',p_span_id,'traceId',s.trace_id,'name',s.name,'subsystem',s.subsystem,'at',s.at,'endedAt',ts,'status',p_status,'errorCode',p_error_code,'detail',p_detail,'seq',nseq);
END $$;

CREATE FUNCTION eternyx_agent_trace.verify_scope(p_tenant text,p_actor text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE r record; prev text:='0000000000000000000000000000000000000000000000000000000000000000'; n bigint:=0; end_prev text:='0000000000000000000000000000000000000000000000000000000000000000'; end_n bigint:=0;
BEGIN
  FOR r IN SELECT * FROM eternyx_agent_trace.spans WHERE tenant_id=p_tenant AND actor_id=p_actor ORDER BY seq LOOP
    n:=r.seq;
    IF r.prev_hash IS DISTINCT FROM prev THEN RETURN jsonb_build_object('valid',false,'brokenAt',r.seq,'endsBrokenAt',null,'reason','PREV_HASH_MISMATCH','entries',n,'ends',end_n,'headHash',prev); END IF;
    IF eternyx_agent_trace.span_hash(r.seq,r.at,r.span_id,r.trace_id,r.parent_id,r.name,r.subsystem,r.prev_hash) IS DISTINCT FROM r.entry_hash THEN RETURN jsonb_build_object('valid',false,'brokenAt',r.seq,'endsBrokenAt',null,'reason','ENTRY_HASH_MISMATCH','entries',n,'ends',end_n,'headHash',prev); END IF;
    prev:=r.entry_hash;
  END LOOP;
  FOR r IN SELECT * FROM eternyx_agent_trace.span_ends WHERE tenant_id=p_tenant AND actor_id=p_actor ORDER BY seq LOOP
    end_n:=r.seq;
    IF r.prev_hash IS DISTINCT FROM end_prev THEN RETURN jsonb_build_object('valid',false,'brokenAt',null,'endsBrokenAt',r.seq,'reason','END_PREV_HASH_MISMATCH','entries',n,'ends',end_n,'headHash',prev); END IF;
    IF eternyx_agent_trace.end_hash(r.seq,r.at,r.span_id,r.status,r.error_code,r.detail,r.prev_hash) IS DISTINCT FROM r.entry_hash THEN RETURN jsonb_build_object('valid',false,'brokenAt',null,'endsBrokenAt',r.seq,'reason','END_ENTRY_HASH_MISMATCH','entries',n,'ends',end_n,'headHash',prev); END IF;
    end_prev:=r.entry_hash;
  END LOOP;
  IF EXISTS (SELECT 1 FROM eternyx_agent_trace.meta WHERE tenant_id=p_tenant AND actor_id=p_actor AND (span_head_hash IS DISTINCT FROM prev OR end_head_hash IS DISTINCT FROM end_prev)) THEN RETURN jsonb_build_object('valid',false,'brokenAt',n+1,'endsBrokenAt',end_n+1,'reason','HEAD_HASH_MISMATCH','entries',n,'ends',end_n,'headHash',prev); END IF;
  RETURN jsonb_build_object('valid',true,'brokenAt',null,'endsBrokenAt',null,'reason',null,'entries',n,'ends',end_n,'headHash',prev);
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_trace FROM PUBLIC, anon, authenticated, service_role;
