\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE a uuid:='10000000-0000-0000-0000-000000000001'; b uuid:='10000000-0000-0000-0000-000000000002'; mid uuid; aid uuid; h text; r text; f record;
 p jsonb:='{"objective":"verify","tasks":[{"id":"sum","tool":"math.sum","input":{"values":[12,25,8]}},{"id":"txt","tool":"text.stats","input":{"text":"one\r\ntwo\u00a0😀"}}]}';
 good jsonb:='[{"taskId":"sum","tool":"math.sum","output":{"sum":45}},{"taskId":"txt","tool":"text.stats","output":{"characters":10,"words":3,"lines":2}}]';
 bad jsonb;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  FOR f IN SELECT oid FROM pg_proc WHERE pronamespace='eternyx_agent_private'::regnamespace LOOP
   IF has_function_privilege(r,f.oid,'EXECUTE') THEN RAISE EXCEPTION 'function privilege leaked'; END IF;
  END LOOP;
 END LOOP;
 IF eternyx_agent_private.expected_task_output('{"tool":"text.stats","input":{"text":""}}') IS DISTINCT FROM '{"characters":0,"words":0,"lines":0}'::jsonb THEN RAISE EXCEPTION 'empty text mismatch'; END IF;
 IF eternyx_agent_private.expected_task_output('{"tool":"text.stats","input":{"text":"a\rb\nc\r\n"}}') IS DISTINCT FROM '{"characters":7,"words":3,"lines":4}'::jsonb THEN RAISE EXCEPTION 'newline mismatch'; END IF;
 IF eternyx_agent_private.expected_task_output('{"tool":"math.sum","input":{"values":[]}}') IS DISTINCT FROM '{"sum":0}'::jsonb THEN RAISE EXCEPTION 'empty sum mismatch'; END IF;
 mid:=eternyx_agent_private.create_review(a,p); h:=eternyx_agent_private.manifest_digest(p);
 aid:=eternyx_agent_private.approve_review(a,mid,h,60);
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'COMPLETION_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h);
 BEGIN PERFORM eternyx_agent_private.complete_execution(b,mid,aid,h,good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'COMPLETION_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,gen_random_uuid(),h,good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'COMPLETION_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,repeat('b',64),good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'COMPLETION_DENIED' THEN RAISE; END IF; END;
 FOREACH bad IN ARRAY ARRAY['[]'::jsonb,jsonb_build_array(good->0,good->0),jsonb_set(good,'{1,taskId}','"other"'),jsonb_set(good,'{1,tool}','"shell.exec"'),jsonb_set(good,'{0,output,extra}','true')] LOOP
  BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,bad); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT IN ('INVALID_RESULTS','RESULT_VERIFICATION_FAILED') THEN RAISE; END IF; END;
  IF EXISTS(SELECT FROM eternyx_agent_private.receipts WHERE mission_id=mid) THEN RAISE EXCEPTION 'partial receipt retained'; END IF;
 END LOOP;
 bad:=jsonb_set(good,'{1,output,words}','99');
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,bad); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RESULT_VERIFICATION_FAILED' THEN RAISE; END IF; END;
 IF EXISTS(SELECT FROM eternyx_agent_private.receipts WHERE mission_id=mid) OR (SELECT state FROM eternyx_agent_private.missions WHERE id=mid)<>'executing' THEN RAISE EXCEPTION 'failed verification changed state'; END IF;
 BEGIN PERFORM eternyx_agent_private.recover_stale_execution(a,mid,aid); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RECOVERY_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,good);
 IF (SELECT state FROM eternyx_agent_private.missions WHERE id=mid)<>'completed' OR (SELECT count(*) FROM eternyx_agent_private.receipts WHERE mission_id=mid)<>2 OR (SELECT count(*) FROM eternyx_agent_private.audit_events WHERE mission_id=mid AND event='completed')<>1 THEN RAISE EXCEPTION 'completion missing'; END IF;
 IF EXISTS(SELECT FROM eternyx_agent_private.receipts WHERE mission_id=mid AND output_hash<>eternyx_agent_private.manifest_digest(output)) THEN RAISE EXCEPTION 'receipt digest mismatch'; END IF;
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'COMPLETION_DENIED' THEN RAISE; END IF; END;
 mid:=eternyx_agent_private.create_review(a,p);aid:=eternyx_agent_private.approve_review(a,mid,h,60);PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h);
 UPDATE eternyx_agent_private.missions SET execution_started_at=clock_timestamp()-interval '6 minutes' WHERE id=mid;
 BEGIN PERFORM eternyx_agent_private.complete_execution(a,mid,aid,h,good); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'EXECUTION_WINDOW_EXPIRED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.recover_stale_execution(b,mid,aid); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RECOVERY_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_private.recover_stale_execution(a,mid,aid);
 IF (SELECT state FROM eternyx_agent_private.missions WHERE id=mid)<>'failed' OR (SELECT state FROM eternyx_agent_private.approvals WHERE id=aid)<>'consumed' OR EXISTS(SELECT FROM eternyx_agent_private.receipts WHERE mission_id=mid) THEN RAISE EXCEPTION 'unsafe recovery'; END IF;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.recover_stale_execution(a,mid,aid); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RECOVERY_DENIED' THEN RAISE; END IF; END;
END $$;
ROLLBACK;
SELECT 'Agent verified completion and recovery acceptance passed' AS result;
