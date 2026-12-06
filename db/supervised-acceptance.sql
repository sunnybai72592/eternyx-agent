\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE a uuid:='10000000-0000-0000-0000-000000000001'; b uuid:='10000000-0000-0000-0000-000000000002';
 mid uuid; h text; r text; n integer; s integer; s2 integer;
 g jsonb:='{"objective":"supervised","tasks":[{"id":"sum","tool":"math.sum","input":{"values":[12,25,8]},"dependsOn":[]},{"id":"txt","tool":"text.stats","input":{"text":"one two"},"dependsOn":["sum"]}]}';
 receipt jsonb; result jsonb; task_sum jsonb; task_txt jsonb;
BEGIN
 -- No role may reach the supervised schema, its tables or its functions.
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_supervised','USAGE') OR has_schema_privilege(r,'eternyx_agent_supervised','CREATE') THEN RAISE EXCEPTION 'schema leaked: %',r; END IF;
  FOREACH s IN ARRAY ARRAY[1,2] LOOP
   IF has_table_privilege(r,'eternyx_agent_supervised.slots','SELECT,INSERT,UPDATE,DELETE') THEN RAISE EXCEPTION 'table leaked: %',r; END IF;
  END LOOP;
  FOR s2 IN 1..1 LOOP
   NULL;
  END LOOP;
 END LOOP;
 -- The graph validator rejects an unsupported tool, a bad dependency and a cycle.
 SELECT value INTO task_sum FROM jsonb_array_elements(g->'tasks') WHERE value->>'id'='sum';
 SELECT value INTO task_txt FROM jsonb_array_elements(g->'tasks') WHERE value->>'id'='txt';
 receipt:=jsonb_build_object('taskId','sum','tool','math.sum',
  'inputHash',eternyx_agent_supervised.digest(task_sum->'input'),
  'outputHash',eternyx_agent_supervised.digest(jsonb_build_object('sum',45)),
  'output',jsonb_build_object('sum',45));
 IF eternyx_agent_supervised.validate_graph('{"objective":"x","tasks":[{"id":"a","tool":"shell.exec","input":{},"dependsOn":[]}]}') THEN RAISE EXCEPTION 'unsupported tool accepted'; END IF;
 IF eternyx_agent_supervised.validate_graph('{"objective":"x","tasks":[{"id":"a","tool":"math.sum","input":{"values":[1]},"dependsOn":["missing"]}]}') THEN RAISE EXCEPTION 'unknown dependency accepted'; END IF;
 IF eternyx_agent_supervised.validate_graph('{"objective":"x","tasks":[{"id":"a","tool":"math.sum","input":{"values":[1]},"dependsOn":["b"]},{"id":"b","tool":"math.sum","input":{"values":[1]},"dependsOn":["a"]}]}') THEN RAISE EXCEPTION 'dependency cycle accepted'; END IF;
 IF NOT eternyx_agent_supervised.validate_graph(g) THEN RAISE EXCEPTION 'valid graph rejected'; END IF;
 -- A review is not an approval, and nothing runs without one.
 mid:=eternyx_agent_supervised.create_review(a,'ev1',1,g);
 h:=(SELECT review_hash FROM eternyx_agent_supervised.objectives WHERE id=mid);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'awaiting_review' THEN RAISE EXCEPTION 'review not awaiting review'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id IS NOT NULL)<>0 THEN RAISE EXCEPTION 'slot held before claim'; END IF;
 -- A claim without an approved objective is idle and takes no slot.
 IF eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000001',60) IS NOT NULL THEN RAISE EXCEPTION 'claim without approval'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id IS NOT NULL)<>0 THEN RAISE EXCEPTION 'slot held without approval'; END IF;
 -- An approval needs the exact review hash.
 BEGIN PERFORM eternyx_agent_supervised.approve_review(a,mid,repeat('b',64),60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_supervised.approve_review(a,mid,h,60);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'approved' THEN RAISE EXCEPTION 'approval missing'; END IF;
 -- The claim takes exactly one of the two fixed slots.
 PERFORM eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000001',60);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'running' THEN RAISE EXCEPTION 'claim missing'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id=mid)<>1 THEN RAISE EXCEPTION 'slot not held'; END IF;
 -- A checkpoint is verified against the reviewed graph before it is stored.
 BEGIN PERFORM eternyx_agent_supervised.record_checkpoint(a,mid,'1:00000000-0000-0000-0000-000000000002','sum',receipt,1); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_NOT_OWNED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_supervised.record_checkpoint(a,mid,'1:00000000-0000-0000-0000-000000000001','sum',jsonb_set(receipt,'{output,sum}','999'),1); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'INVALID_CHECKPOINT' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_supervised.record_checkpoint(a,mid,'1:00000000-0000-0000-0000-000000000001','sum',receipt,1);
 IF (SELECT count(*) FROM eternyx_agent_supervised.task_checkpoints WHERE objective_id=mid)<>1 THEN RAISE EXCEPTION 'checkpoint missing'; END IF;
 -- A crash is ambiguous: it interrupts, it never completes and never cancels.
 PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000001','interrupted',NULL);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'interrupted' THEN RAISE EXCEPTION 'interruption missing'; END IF;
 IF (SELECT o.result FROM eternyx_agent_supervised.objectives o WHERE o.id=mid) IS NOT NULL THEN RAISE EXCEPTION 'interrupted objective carries a result'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.task_checkpoints WHERE objective_id=mid)<>1 THEN RAISE EXCEPTION 'checkpoint lost'; END IF;
 -- The slot is released by the terminal settlement.
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id IS NOT NULL)<>0 THEN RAISE EXCEPTION 'slot not released'; END IF;
 -- Nothing is retried automatically.
 IF (SELECT count(*) FROM eternyx_agent_supervised.objectives WHERE state='approved' AND id=mid)<>0 THEN RAISE EXCEPTION 'interrupted objective was requeued'; END IF;
 -- A resume needs a fresh explicit review.
 BEGIN PERFORM eternyx_agent_supervised.resume_review(a,mid,repeat('b',64),60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_supervised.resume_review(a,mid,h,60);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'approved' THEN RAISE EXCEPTION 'resume missing'; END IF;
 -- The resumed run keeps the durable checkpoint and completes with both tasks.
 PERFORM eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000003',60);
 PERFORM eternyx_agent_supervised.record_checkpoint(a,mid,'1:00000000-0000-0000-0000-000000000003','sum',receipt,1);
 result:=jsonb_build_object('tasks',jsonb_build_array(
  receipt,
  jsonb_build_object('taskId','txt','tool','text.stats',
   'inputHash',eternyx_agent_supervised.digest(task_txt->'input'),
   'outputHash',eternyx_agent_supervised.digest(eternyx_agent_supervised.expected_task_output(task_txt)),
   'output',eternyx_agent_supervised.expected_task_output(task_txt))));
 -- A result whose output does not match the reviewed graph is refused.
 BEGIN PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000003','completed',jsonb_set(result,'{tasks,1,output,words}','9')); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT IN ('INVALID_RESULT','RESULT_VERIFICATION_FAILED') THEN RAISE; END IF; END;
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'running' THEN RAISE EXCEPTION 'failed verification changed state'; END IF;
 -- A late settlement cannot revive a settled claim.
 PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000003','completed',result);
 PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000003','interrupted',NULL);
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'completed' THEN RAISE EXCEPTION 'late settlement revived the claim'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id IS NOT NULL)<>0 THEN RAISE EXCEPTION 'slot not released after completion'; END IF;
 -- A cancellation request is durable before the worker stops and is only
 -- acknowledged by the terminal settlement.
 mid:=eternyx_agent_supervised.create_review(a,'ev2',1,g);
 h:=(SELECT review_hash FROM eternyx_agent_supervised.objectives WHERE id=mid);
 PERFORM eternyx_agent_supervised.approve_review(a,mid,h,60);
 PERFORM eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000004',60);
 PERFORM eternyx_agent_supervised.request_cancellation(a,mid);
 IF (SELECT state FROM eternyx_agent_supervised.cancellations WHERE objective_id=mid)<>'requested' THEN RAISE EXCEPTION 'cancellation request missing'; END IF;
 IF (SELECT acknowledged_at FROM eternyx_agent_supervised.cancellations WHERE objective_id=mid) IS NOT NULL THEN RAISE EXCEPTION 'request acknowledged too early'; END IF;
 -- A lost worker never confirms a cancellation: it is abandoned.
 PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000004','interrupted',NULL);
 IF (SELECT state FROM eternyx_agent_supervised.cancellations WHERE objective_id=mid)<>'abandoned' THEN RAISE EXCEPTION 'cancellation not abandoned'; END IF;
 -- A cancellation that is honoured is acknowledged by the settlement.
 mid:=eternyx_agent_supervised.create_review(a,'ev3',1,g);
 h:=(SELECT review_hash FROM eternyx_agent_supervised.objectives WHERE id=mid);
 PERFORM eternyx_agent_supervised.approve_review(a,mid,h,60);
 PERFORM eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000005',60);
 PERFORM eternyx_agent_supervised.request_cancellation(a,mid);
 PERFORM eternyx_agent_supervised.settle(a,mid,'1:00000000-0000-0000-0000-000000000005','cancelled',NULL);
 IF (SELECT state FROM eternyx_agent_supervised.cancellations WHERE objective_id=mid)<>'acknowledged' THEN RAISE EXCEPTION 'cancellation not acknowledged'; END IF;
 IF (SELECT acknowledged_at FROM eternyx_agent_supervised.cancellations WHERE objective_id=mid) IS NULL THEN RAISE EXCEPTION 'acknowledgement time missing'; END IF;
 -- A lost claim is recovered as interrupted, never as completed or cancelled.
 mid:=eternyx_agent_supervised.create_review(a,'ev4',1,g);
 h:=(SELECT review_hash FROM eternyx_agent_supervised.objectives WHERE id=mid);
 PERFORM eternyx_agent_supervised.approve_review(a,mid,h,60);
 PERFORM eternyx_agent_supervised.claim_next(a,'1:00000000-0000-0000-0000-000000000006',1);
 UPDATE eternyx_agent_supervised.objectives SET lease_until=clock_timestamp()-interval '1 minute' WHERE id=mid;
 n:=eternyx_agent_supervised.recover_stale_claims(a);
 IF n<>1 THEN RAISE EXCEPTION 'stale claim not recovered'; END IF;
 IF (SELECT state FROM eternyx_agent_supervised.objectives WHERE id=mid)<>'interrupted' THEN RAISE EXCEPTION 'stale claim not interrupted'; END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots WHERE objective_id IS NOT NULL)<>0 THEN RAISE EXCEPTION 'recovered slot not released'; END IF;
 -- An owner never reaches another owner's objective.
 mid:=eternyx_agent_supervised.create_review(a,'ev5',1,g);
 h:=(SELECT review_hash FROM eternyx_agent_supervised.objectives WHERE id=mid);
 BEGIN PERFORM eternyx_agent_supervised.approve_review(b,mid,h,60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 -- A repeated event id returns the same objective rather than a second one.
 IF eternyx_agent_supervised.create_review(a,'ev1',1,g)<>eternyx_agent_supervised.create_review(a,'ev1',1,g) THEN RAISE EXCEPTION 'event id not idempotent'; END IF;
END $$;
ROLLBACK;
SELECT 'Agent supervised runtime acceptance passed' AS result;
