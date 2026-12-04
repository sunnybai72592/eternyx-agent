-- Dormant candidate: apply after bootstrap-candidate.sql in disposable CI only.
BEGIN;
-- PostgreSQL-specific canonical review digest, not the JS JSON.stringify digest.
CREATE FUNCTION eternyx_agent_private.manifest_digest(p_manifest jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog
AS $$ SELECT encode(sha256(convert_to(p_manifest::text,'UTF8')),'hex') $$;
CREATE FUNCTION eternyx_agent_private.validate_manifest(p_manifest jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE t jsonb; v jsonb; ids text[] := ARRAY[]::text[];
BEGIN
 IF p_manifest IS NULL OR jsonb_typeof(p_manifest)<>'object' OR octet_length(p_manifest::text)>65536 THEN RETURN false; END IF;
 IF (SELECT count(*) FROM jsonb_object_keys(p_manifest))<>2 OR NOT (p_manifest ?& ARRAY['objective','tasks']) THEN RETURN false; END IF;
 IF jsonb_typeof(p_manifest->'objective') IS DISTINCT FROM 'string' OR length(btrim(p_manifest->>'objective')) NOT BETWEEN 1 AND 2000 OR octet_length(p_manifest->>'objective')>8000 THEN RETURN false; END IF;
 IF jsonb_typeof(p_manifest->'tasks') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 IF jsonb_array_length(p_manifest->'tasks') NOT BETWEEN 1 AND 8 THEN RETURN false; END IF;
 FOR t IN SELECT value FROM jsonb_array_elements(p_manifest->'tasks') LOOP
  IF jsonb_typeof(t)<>'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(t))<>3 OR NOT (t ?& ARRAY['id','tool','input']) THEN RETURN false; END IF;
  IF jsonb_typeof(t->'id') IS DISTINCT FROM 'string' OR (t->>'id') !~ '^[A-Za-z0-9_-]{1,64}$' OR (t->>'id')=ANY(ids) THEN RETURN false; END IF;
  ids:=array_append(ids,t->>'id');
  IF jsonb_typeof(t->'tool') IS DISTINCT FROM 'string' OR jsonb_typeof(t->'input') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(t->'input'))<>1 THEN RETURN false; END IF;
  IF t->>'tool'='math.sum' THEN
   IF jsonb_typeof(t->'input'->'values') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
   IF jsonb_array_length(t->'input'->'values')>1000 THEN RETURN false; END IF;
   FOR v IN SELECT value FROM jsonb_array_elements(t->'input'->'values') LOOP
    IF jsonb_typeof(v)<>'number' THEN RETURN false; END IF;
    IF (v::text)::numeric<>trunc((v::text)::numeric) OR abs((v::text)::numeric)>1000000000 THEN RETURN false; END IF;
   END LOOP;
  ELSIF t->>'tool'='text.stats' THEN
   IF jsonb_typeof(t->'input'->'text') IS DISTINCT FROM 'string' OR length(t->'input'->>'text')>20000 OR octet_length(t->'input'->>'text')>20000 THEN RETURN false; END IF;
  ELSE RETURN false;
  END IF;
 END LOOP;
 RETURN true;
END $$;
CREATE FUNCTION eternyx_agent_private.create_review(p_owner uuid,p_manifest jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE mid uuid;
BEGIN
 IF p_owner IS NULL OR NOT eternyx_agent_private.validate_manifest(p_manifest) THEN RAISE EXCEPTION 'INVALID_MANIFEST'; END IF;
 INSERT INTO eternyx_agent_private.missions(owner_id,objective,manifest,review_hash)
 VALUES(p_owner,p_manifest->>'objective',p_manifest,eternyx_agent_private.manifest_digest(p_manifest)) RETURNING id INTO mid;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,mid,'reviewed');
 RETURN mid;
END $$;
CREATE FUNCTION eternyx_agent_private.approve_review(p_owner uuid,p_mission uuid,p_hash text,p_ttl_seconds integer)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE; aid uuid; ts timestamptz;
BEGIN
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 300 THEN RAISE EXCEPTION 'INVALID_TTL'; END IF;
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state<>'awaiting_review' OR p_hash IS DISTINCT FROM m.review_hash OR m.review_hash IS DISTINCT FROM eternyx_agent_private.manifest_digest(m.manifest) OR NOT eternyx_agent_private.validate_manifest(m.manifest) THEN RAISE EXCEPTION 'REVIEW_DENIED'; END IF;
 ts:=clock_timestamp();
 INSERT INTO eternyx_agent_private.approvals(owner_id,mission_id,review_hash,issued_at,expires_at)
 VALUES(p_owner,p_mission,p_hash,ts,ts+make_interval(secs=>p_ttl_seconds)) RETURNING id INTO aid;
 UPDATE eternyx_agent_private.missions SET state='approved' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,p_mission,'approved');
 RETURN aid;
END $$;
CREATE FUNCTION eternyx_agent_private.claim_execution(p_owner uuid,p_mission uuid,p_approval uuid,p_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE; a eternyx_agent_private.approvals%ROWTYPE; ts timestamptz;
BEGIN
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state<>'approved' OR p_hash IS DISTINCT FROM m.review_hash OR m.review_hash IS DISTINCT FROM eternyx_agent_private.manifest_digest(m.manifest) OR NOT eternyx_agent_private.validate_manifest(m.manifest) THEN RAISE EXCEPTION 'CLAIM_DENIED'; END IF;
 SELECT * INTO a FROM eternyx_agent_private.approvals WHERE owner_id=p_owner AND mission_id=p_mission AND id=p_approval FOR UPDATE;
 IF NOT FOUND OR a.state<>'active' OR a.review_hash IS DISTINCT FROM p_hash THEN RAISE EXCEPTION 'CLAIM_DENIED'; END IF;
 ts:=clock_timestamp();
 IF ts<a.issued_at OR ts>=a.expires_at THEN RAISE EXCEPTION 'CLAIM_EXPIRED'; END IF;
 UPDATE eternyx_agent_private.approvals SET state='consumed' WHERE id=p_approval;
 UPDATE eternyx_agent_private.missions SET state='executing' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,p_mission,'claimed');
 RETURN m.manifest;
END $$;
CREATE FUNCTION eternyx_agent_private.cancel_review(p_owner uuid,p_mission uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE;
BEGIN
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state NOT IN ('awaiting_review','approved') THEN RAISE EXCEPTION 'CANCEL_DENIED'; END IF;
 UPDATE eternyx_agent_private.approvals SET state='revoked' WHERE owner_id=p_owner AND mission_id=p_mission AND state='active';
 IF FOUND THEN INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,p_mission,'revoked'); END IF;
 UPDATE eternyx_agent_private.missions SET state='cancelled' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,p_mission,'cancelled');
END $$;
CREATE FUNCTION eternyx_agent_private.fail_execution(p_owner uuid,p_mission uuid,p_approval uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE;
BEGIN
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state<>'executing' OR NOT EXISTS(SELECT FROM eternyx_agent_private.approvals WHERE owner_id=p_owner AND mission_id=p_mission AND id=p_approval AND state='consumed') THEN RAISE EXCEPTION 'FAIL_DENIED'; END IF;
 UPDATE eternyx_agent_private.missions SET state='failed' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES(p_owner,p_mission,'failed');
END $$;
-- No completion function until verified receipt ingestion is implemented.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_private FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
