\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE r text; s text; n bigint;
BEGIN
 -- No role may reach the scheduler schema, its tables or its functions.
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_scheduler','USAGE') OR has_schema_privilege(r,'eternyx_agent_scheduler','CREATE') THEN
   RAISE EXCEPTION 'scheduler schema leaked: %',r;
  END IF;
  FOREACH s IN ARRAY ARRAY['work_items','scheduler_events','scheduler_meta'] LOOP
   IF has_table_privilege(r,'eternyx_agent_scheduler.'||s,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'scheduler table leaked: % %',r,s;
   END IF;
  END LOOP;
 END LOOP;
 -- The scheduler schema is default deny and unreachable through the API.
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
     WHERE s.nspname='eternyx_agent_scheduler' AND c.relkind='r'
       AND c.relrowsecurity AND c.relforcerowsecurity)<>3 THEN
  RAISE EXCEPTION 'scheduler RLS not enabled and forced';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='eternyx_agent_scheduler') THEN
  RAISE EXCEPTION 'unexpected scheduler policy';
 END IF;
 -- The first claim takes fence one.
 PERFORM eternyx_agent_scheduler.claim('objectives','w1','00000000-0000-4000-8000-000000000001',60);
 IF (SELECT fence FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w1') IS DISTINCT FROM 1 THEN
  RAISE EXCEPTION 'first fence is not one';
 END IF;
 IF (SELECT attempts FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w1') IS DISTINCT FROM 1 THEN
  RAISE EXCEPTION 'attempt not counted';
 END IF;
 -- A live lease is exclusive.
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','w1','00000000-0000-4000-8000-000000000002',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'WORK_ITEM_ALREADY_LEASED' THEN RAISE; END IF;
 END;
 -- A holder that does not own the claim can neither renew nor settle it.
 BEGIN
  PERFORM eternyx_agent_scheduler.renew('objectives','w1',1,'00000000-0000-4000-8000-000000000099',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_CLAIM_LOST' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_scheduler.settle('objectives','w1',1,'00000000-0000-4000-8000-000000000099','completed',NULL,3,1);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_CLAIM_LOST' THEN RAISE; END IF;
 END;
 -- A released claim does not consume the retry budget.
 PERFORM eternyx_agent_scheduler.release('objectives','w1',1,'00000000-0000-4000-8000-000000000001');
 IF (SELECT attempts FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w1')<>0 THEN
  RAISE EXCEPTION 'release consumed an attempt';
 END IF;
 -- A transient failure waits for its backoff instead of being written off.
 PERFORM eternyx_agent_scheduler.claim('objectives','w1','00000000-0000-4000-8000-000000000004',60);
 PERFORM eternyx_agent_scheduler.settle('objectives','w1',2,'00000000-0000-4000-8000-000000000004','failed','WORKER_CRASHED',3,60);
 IF (SELECT state FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w1')<>'pending' THEN
  RAISE EXCEPTION 'transient failure was written off';
 END IF;
 IF (SELECT count(*) FROM eternyx_agent_scheduler.dead_letters)<>0 THEN RAISE EXCEPTION 'transient failure dead-lettered'; END IF;
 -- A work item waiting out its backoff is not claimable yet.
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','w1','00000000-0000-4000-8000-000000000006',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'WORK_ITEM_NOT_YET_DUE' THEN RAISE; END IF;
 END;
 -- A written-off work item is never run again.
 PERFORM eternyx_agent_scheduler.claim('objectives','w3','00000000-0000-4000-8000-000000000005',60);
 PERFORM eternyx_agent_scheduler.settle('objectives','w3',1,'00000000-0000-4000-8000-000000000005','failed','POLICY_DENIED',1,60);
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','w3','00000000-0000-4000-8000-000000000008',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'WORK_ITEM_DEAD_LETTERED' THEN RAISE; END IF;
 END;
 IF (SELECT count(*) FROM eternyx_agent_scheduler.dead_letters)<>1 THEN RAISE EXCEPTION 'dead letter missing'; END IF;
 IF (SELECT last_error FROM eternyx_agent_scheduler.dead_letters)<>'POLICY_DENIED' THEN RAISE EXCEPTION 'dead letter reason missing'; END IF;
 -- An interrupted claim is never retried: the work is ambiguous.
 PERFORM eternyx_agent_scheduler.claim('objectives','w4','00000000-0000-4000-8000-000000000009',60);
 PERFORM eternyx_agent_scheduler.settle('objectives','w4',1,'00000000-0000-4000-8000-000000000009','interrupted','WORKER_CRASHED',3,60);
 IF (SELECT state FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w4')<>'dead' THEN
  RAISE EXCEPTION 'interruption was not written off';
 END IF;
 -- An expired lease is ambiguous and must never be replayed.
 PERFORM eternyx_agent_scheduler.claim('objectives','w5','00000000-0000-4000-8000-000000000007',1);
 UPDATE eternyx_agent_scheduler.work_items SET lease_until=clock_timestamp()-interval '1 minute'
  WHERE store='objectives' AND work_id='w5';
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','w5','00000000-0000-4000-8000-000000000010',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_LEASE_EXPIRED' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_scheduler.renew('objectives','w5',1,'00000000-0000-4000-8000-000000000007',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_LEASE_EXPIRED' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_scheduler.settle('objectives','w5',1,'00000000-0000-4000-8000-000000000007','completed',NULL,3,1);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_LEASE_EXPIRED' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_scheduler.release('objectives','w5',1,'00000000-0000-4000-8000-000000000007');
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_LEASE_EXPIRED' THEN RAISE; END IF;
 END;
 n:=eternyx_agent_scheduler.recover_expired();
 IF n<>1 THEN RAISE EXCEPTION 'expired lease not recovered'; END IF;
 IF NOT EXISTS(SELECT 1 FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='w5'
   AND state='dead' AND fence=1 AND attempts=1 AND last_error='AMBIGUOUS_LEASE_EXPIRY'
   AND claim_id IS NULL AND lease_until IS NULL AND next_attempt_at IS NULL) THEN
  RAISE EXCEPTION 'expired lease not quarantined';
 END IF;
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','w5','00000000-0000-4000-8000-000000000010',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'WORK_ITEM_DEAD_LETTERED' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM eternyx_agent_scheduler.settle('objectives','w5',1,'00000000-0000-4000-8000-000000000007','completed',NULL,3,1);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_CLAIM_LOST' THEN RAISE; END IF;
 END;
 IF eternyx_agent_scheduler.recover_expired()<>0 THEN RAISE EXCEPTION 'recovery not idempotent'; END IF;
 -- Legacy expiry-pending rows also require reconciliation, not replay.
 INSERT INTO eternyx_agent_scheduler.work_items(store,work_id,state,fence,attempts,last_error)
 VALUES('objectives','legacy-expired','pending',1,1,'LEASE_EXPIRED');
 BEGIN
  PERFORM eternyx_agent_scheduler.claim('objectives','legacy-expired','00000000-0000-4000-8000-000000000010',60);
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_RECONCILIATION_REQUIRED' THEN RAISE; END IF;
 END;
 IF eternyx_agent_scheduler.recover_expired()<>1 THEN RAISE EXCEPTION 'legacy expiry not recovered'; END IF;
 IF NOT EXISTS(SELECT 1 FROM eternyx_agent_scheduler.work_items WHERE store='objectives' AND work_id='legacy-expired' AND state='dead' AND last_error='AMBIGUOUS_LEASE_EXPIRY') THEN
  RAISE EXCEPTION 'legacy expiry not quarantined';
 END IF;
 -- The event chain is hash chained and verifies.
 IF (SELECT (eternyx_agent_scheduler.verify_chain()->>'valid')::boolean) IS DISTINCT FROM true THEN
  RAISE EXCEPTION 'event chain does not verify';
 END IF;
 -- The append-only guarantee lives in the schema.
 BEGIN
  UPDATE eternyx_agent_scheduler.scheduler_events SET kind='settled' WHERE seq=1;
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_APPEND_ONLY' THEN RAISE; END IF;
 END;
 BEGIN
  DELETE FROM eternyx_agent_scheduler.scheduler_events WHERE seq=1;
  RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'SCHEDULER_APPEND_ONLY' THEN RAISE; END IF;
 END;
 -- Every entry links to its predecessor.
 IF (SELECT count(*) FROM eternyx_agent_scheduler.scheduler_events e
     WHERE e.seq>1 AND e.prev_hash<>(SELECT entry_hash FROM eternyx_agent_scheduler.scheduler_events p WHERE p.seq=e.seq-1))<>0 THEN
  RAISE EXCEPTION 'chain link missing';
 END IF;
END $$;
ROLLBACK;
SELECT 'Agent durable mission scheduler acceptance passed' AS result;
