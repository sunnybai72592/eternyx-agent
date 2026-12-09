\set ON_ERROR_STOP on
-- All prospective grants and sequential fixture rows roll back.
BEGIN;
DO $$
DECLARE role_name text; relation_name text; f record;
BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_quota_rehearsal_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN RAISE EXCEPTION 'unsafe owner'; END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','eternyx_quota_rehearsal_agent','eternyx_quota_rehearsal_universe','eternyx_quota_rehearsal_reviewer'] LOOP
  IF has_schema_privilege(role_name,'eternyx_quota_rehearsal','USAGE,CREATE') THEN RAISE EXCEPTION 'schema grant leaked: %',role_name; END IF;
  FOREACH relation_name IN ARRAY ARRAY['gate','attempts','events'] LOOP
   IF has_table_privilege(role_name,'eternyx_quota_rehearsal.'||relation_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'table grant leaked: %',role_name; END IF;
  END LOOP;
  FOR f IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_quota_rehearsal' LOOP
   IF has_function_privilege(role_name,f.oid,'EXECUTE') THEN RAISE EXCEPTION 'function grant leaked: %',role_name; END IF;
  END LOOP;
 END LOOP;
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_quota_rehearsal' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)<>3 THEN RAISE EXCEPTION 'RLS posture failed'; END IF;
 IF EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname='eternyx_quota_rehearsal' AND (r.rolname<>'eternyx_quota_rehearsal_owner' OR NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog'],false))) THEN RAISE EXCEPTION 'unsafe routine owner or search path'; END IF;
END $$;

-- Simulated service identities only. No hosted role or customer grant.
SET LOCAL ROLE eternyx_quota_rehearsal_owner;
GRANT USAGE ON SCHEMA eternyx_quota_rehearsal TO eternyx_quota_rehearsal_agent,eternyx_quota_rehearsal_universe,eternyx_quota_rehearsal_reviewer;
GRANT EXECUTE ON FUNCTION eternyx_quota_rehearsal.agent_reserve(text,bigint),eternyx_quota_rehearsal.agent_claim(uuid),eternyx_quota_rehearsal.agent_finish(uuid,uuid,text) TO eternyx_quota_rehearsal_agent;
GRANT EXECUTE ON FUNCTION eternyx_quota_rehearsal.universe_reserve(text,bigint),eternyx_quota_rehearsal.universe_claim(uuid),eternyx_quota_rehearsal.universe_finish(uuid,uuid,text) TO eternyx_quota_rehearsal_universe;
GRANT EXECUTE ON FUNCTION eternyx_quota_rehearsal.reviewer_recover(uuid),eternyx_quota_rehearsal.reviewer_reconcile_synthetic(uuid,uuid) TO eternyx_quota_rehearsal_reviewer;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_agent;
DO $$ DECLARE x jsonb;
BEGIN
 BEGIN PERFORM eternyx_quota_rehearsal.agent_reserve('paid',1); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_ADMISSION_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.agent_reserve('null',NULL); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_ADMISSION_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM count(*) FROM eternyx_quota_rehearsal.attempts; RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM eternyx_quota_rehearsal.reserve_internal('universe','forged',0); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM eternyx_quota_rehearsal.universe_reserve('forged',0); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 x:=eternyx_quota_rehearsal.agent_reserve('cross-product-key',0);
 IF x->>'state'<>'reserved' OR x->'costMicroUsd'<>'null'::jsonb OR x->'externalDispatch'<>'false'::jsonb THEN RAISE EXCEPTION 'bad reservation'; END IF;
 PERFORM set_config('quota.fixture_id',x->>'attemptId',true);
END $$;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_universe;
DO $$ BEGIN
 BEGIN PERFORM eternyx_quota_rehearsal.universe_reserve('cross-product-key',0); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_DUPLICATE_REQUEST' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.universe_reserve('other',0); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_CONCURRENCY_LIMIT' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.universe_claim(current_setting('quota.fixture_id')::uuid); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_NOT_RESERVED' THEN RAISE; END IF; END;
END $$;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_agent;
DO $$ DECLARE a uuid:=current_setting('quota.fixture_id')::uuid; x jsonb; f uuid;
BEGIN
 x:=eternyx_quota_rehearsal.agent_claim(a); f:=(x->>'fence')::uuid;
 PERFORM set_config('quota.fixture_fence',f::text,true);
 BEGIN PERFORM eternyx_quota_rehearsal.agent_claim(a); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_NOT_RESERVED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.agent_finish(a,gen_random_uuid(),'synthetic-zero'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_FENCE_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.reviewer_recover(a); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_reviewer;
SELECT eternyx_quota_rehearsal.reviewer_recover(current_setting('quota.fixture_id')::uuid);
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_agent;
DO $$ BEGIN
 BEGIN PERFORM eternyx_quota_rehearsal.agent_finish(current_setting('quota.fixture_id')::uuid,current_setting('quota.fixture_fence')::uuid,'synthetic-zero'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_FENCE_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_quota_rehearsal.agent_reserve('held',0); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_RECONCILIATION_REQUIRED' THEN RAISE; END IF; END;
END $$;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_reviewer;
DO $$ BEGIN
 BEGIN PERFORM eternyx_quota_rehearsal.reviewer_reconcile_synthetic(current_setting('quota.fixture_id')::uuid,NULL); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_EVIDENCE_REQUIRED' THEN RAISE; END IF; END;
 PERFORM eternyx_quota_rehearsal.reviewer_reconcile_synthetic(current_setting('quota.fixture_id')::uuid,gen_random_uuid());
END $$;
RESET ROLE;
SET LOCAL ROLE eternyx_quota_rehearsal_owner;
DO $$ BEGIN
 IF (SELECT state FROM eternyx_quota_rehearsal.attempts WHERE id=current_setting('quota.fixture_id')::uuid)<>'reconciled' THEN RAISE EXCEPTION 'reconciliation failed'; END IF;
 IF (SELECT count(*) FROM eternyx_quota_rehearsal.events)<>4 THEN RAISE EXCEPTION 'audit events mismatch'; END IF;
END $$;
ROLLBACK;

-- Exact rolling limits and trusted time are tested via owner-only helpers.
BEGIN;
SET LOCAL ROLE eternyx_quota_rehearsal_owner;
DO $$
DECLARE t timestamptz:='2026-01-01T00:00:00Z'; at_time timestamptz; a uuid; f uuid; i integer; x jsonb;
BEGIN
 FOR i IN 0..39 LOOP
  at_time:=t+((i/10)*interval '60 seconds');
  x:=eternyx_quota_rehearsal.reserve_internal(CASE WHEN i%2=0 THEN 'agent' ELSE 'universe' END,'quota-'||i,0,at_time);
  a:=(x->>'attemptId')::uuid;
  x:=eternyx_quota_rehearsal.claim_internal(CASE WHEN i%2=0 THEN 'agent' ELSE 'universe' END,a,at_time); f:=(x->>'fence')::uuid;
  PERFORM eternyx_quota_rehearsal.finish_internal(CASE WHEN i%2=0 THEN 'agent' ELSE 'universe' END,a,f,'synthetic-zero',at_time);
  IF i=9 THEN
   BEGIN PERFORM eternyx_quota_rehearsal.reserve_internal('universe','too-fast',0,t+interval '59 seconds'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_MINUTE_LIMIT' THEN RAISE; END IF; END;
  END IF;
 END LOOP;
 BEGIN PERFORM eternyx_quota_rehearsal.reserve_internal('agent','too-many',0,t+interval '23 hours 59 minutes 59 seconds'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_DAY_LIMIT' THEN RAISE; END IF; END;
 x:=eternyx_quota_rehearsal.reserve_internal('agent','next-day',0,t+interval '24 hours'); a:=(x->>'attemptId')::uuid;
 x:=eternyx_quota_rehearsal.claim_internal('agent',a,t+interval '24 hours'); f:=(x->>'fence')::uuid;
 PERFORM eternyx_quota_rehearsal.finish_internal('agent',a,f,'uncertain',t+interval '24 hours');
 BEGIN PERFORM eternyx_quota_rehearsal.reserve_internal('universe','still-held',0,t+interval '48 hours'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_RECONCILIATION_REQUIRED' THEN RAISE; END IF; END;
 PERFORM eternyx_quota_rehearsal.reconcile_internal(a,gen_random_uuid(),t+interval '48 hours');
 BEGIN PERFORM eternyx_quota_rehearsal.reserve_internal('agent','backward',0,t); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'QUOTA_CLOCK_DENIED' THEN RAISE; END IF; END;
 IF (SELECT count(*) FROM eternyx_quota_rehearsal.attempts)<>41 OR (SELECT count(*) FROM eternyx_quota_rehearsal.events)<>124 THEN RAISE EXCEPTION 'attempt or audit count wrong'; END IF;
END $$;
ROLLBACK;
DO $$ BEGIN
 IF EXISTS(SELECT FROM eternyx_quota_rehearsal.attempts) OR EXISTS(SELECT FROM eternyx_quota_rehearsal.events) THEN RAISE EXCEPTION 'fixture rows survived rollback'; END IF;
 IF has_schema_privilege('eternyx_quota_rehearsal_agent','eternyx_quota_rehearsal','USAGE') OR has_function_privilege('eternyx_quota_rehearsal_agent','eternyx_quota_rehearsal.agent_reserve(text,bigint)','EXECUTE') THEN RAISE EXCEPTION 'prospective grants survived rollback'; END IF;
END $$;
SELECT 'Dormant quota authority sequential acceptance passed' AS result;
