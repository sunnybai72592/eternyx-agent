-- Review candidate only; replay after the lifecycle candidate.
BEGIN;
ALTER TABLE eternyx_agent_private.missions ADD COLUMN execution_started_at timestamptz;
CREATE OR REPLACE FUNCTION eternyx_agent_private.claim_execution(p_owner uuid,p_mission uuid,p_approval uuid,p_hash text)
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
 UPDATE eternyx_agent_private.missions SET state='executing', execution_started_at=ts WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event,created_at) VALUES(p_owner,p_mission,'claimed',ts);
 RETURN m.manifest;
END $$;

-- Independent recomputation, using the ECMAScript whitespace set and Unicode
-- code point counts. This establishes result correctness, not worker identity.
CREATE FUNCTION eternyx_agent_private.expected_task_output(p_task jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE txt text; ws text:=U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'; total numeric;
BEGIN
 IF p_task->>'tool'='math.sum' THEN
  SELECT coalesce(sum((value::text)::numeric),0) INTO total FROM jsonb_array_elements(p_task->'input'->'values');
  RETURN jsonb_build_object('sum',total);
 ELSIF p_task->>'tool'='text.stats' THEN
  txt:=p_task->'input'->>'text';
  RETURN jsonb_build_object('characters',char_length(txt),'words',regexp_count(translate(txt,ws,repeat(' ',char_length(ws))),'[^ ]+'),'lines',CASE WHEN txt='' THEN 0 ELSE 1+regexp_count(txt,E'\r\n|\r|\n') END);
 ELSE RAISE EXCEPTION 'TOOL_DENIED';
 END IF;
END $$;

CREATE FUNCTION eternyx_agent_private.complete_execution(p_owner uuid,p_mission uuid,p_approval uuid,p_hash text,p_results jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE; a eternyx_agent_private.approvals%ROWTYPE; item jsonb; task jsonb; ids text[]:=ARRAY[]::text[]; ts timestamptz;
BEGIN
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state<>'executing' OR m.review_hash IS DISTINCT FROM p_hash OR m.review_hash IS DISTINCT FROM eternyx_agent_private.manifest_digest(m.manifest) OR NOT eternyx_agent_private.validate_manifest(m.manifest) THEN RAISE EXCEPTION 'COMPLETION_DENIED'; END IF;
 SELECT * INTO a FROM eternyx_agent_private.approvals WHERE owner_id=p_owner AND mission_id=p_mission AND id=p_approval FOR UPDATE;
 IF NOT FOUND OR a.state<>'consumed' OR a.review_hash IS DISTINCT FROM p_hash THEN RAISE EXCEPTION 'COMPLETION_DENIED'; END IF;
 ts:=clock_timestamp();
 IF m.execution_started_at IS NULL OR ts<m.execution_started_at OR ts>=m.execution_started_at+interval '5 minutes' THEN RAISE EXCEPTION 'EXECUTION_WINDOW_EXPIRED'; END IF;
 IF p_results IS NULL OR jsonb_typeof(p_results)<>'array' OR octet_length(p_results::text)>65536 THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
 IF jsonb_array_length(p_results)<>jsonb_array_length(m.manifest->'tasks') THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_results) LOOP
  IF jsonb_typeof(item)<>'object' THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(item))<>3 OR NOT(item ?& ARRAY['taskId','tool','output']) OR jsonb_typeof(item->'taskId') IS DISTINCT FROM 'string' OR jsonb_typeof(item->'tool') IS DISTINCT FROM 'string' OR jsonb_typeof(item->'output') IS DISTINCT FROM 'object' OR octet_length((item->'output')::text)>8192 THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
  IF (item->>'taskId')=ANY(ids) THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
  ids:=array_append(ids,item->>'taskId');
  SELECT value INTO task FROM jsonb_array_elements(m.manifest->'tasks') WHERE value->>'id'=item->>'taskId';
  IF NOT FOUND OR task->>'tool' IS DISTINCT FROM item->>'tool' THEN RAISE EXCEPTION 'INVALID_RESULTS'; END IF;
  IF item->'output' IS DISTINCT FROM eternyx_agent_private.expected_task_output(task) THEN RAISE EXCEPTION 'RESULT_VERIFICATION_FAILED'; END IF;
  INSERT INTO eternyx_agent_private.receipts(owner_id,mission_id,approval_id,task_id,tool,input_hash,output_hash,output)
  VALUES(p_owner,p_mission,p_approval,item->>'taskId',item->>'tool',eternyx_agent_private.manifest_digest(task->'input'),eternyx_agent_private.manifest_digest(item->'output'),item->'output');
 END LOOP;
 UPDATE eternyx_agent_private.missions SET state='completed' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event,created_at) VALUES(p_owner,p_mission,'completed',ts);
END $$;

-- Explicit operator reconciliation only. Never requeue or restore consumed grants.
CREATE FUNCTION eternyx_agent_private.recover_stale_execution(p_owner uuid,p_mission uuid,p_approval uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog
AS $$
DECLARE m eternyx_agent_private.missions%ROWTYPE; ts timestamptz;
BEGIN
 SELECT * INTO m FROM eternyx_agent_private.missions WHERE owner_id=p_owner AND id=p_mission FOR UPDATE;
 IF NOT FOUND OR m.state<>'executing' OR NOT EXISTS(SELECT FROM eternyx_agent_private.approvals WHERE owner_id=p_owner AND mission_id=p_mission AND id=p_approval AND state='consumed') THEN RAISE EXCEPTION 'RECOVERY_DENIED'; END IF;
 ts:=clock_timestamp();
 IF m.execution_started_at IS NULL OR ts<m.execution_started_at+interval '5 minutes' THEN RAISE EXCEPTION 'RECOVERY_DENIED'; END IF;
 UPDATE eternyx_agent_private.missions SET state='failed' WHERE id=p_mission;
 INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event,created_at) VALUES(p_owner,p_mission,'failed',ts);
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_private FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
