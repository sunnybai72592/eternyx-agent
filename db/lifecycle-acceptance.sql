\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE a uuid:='10000000-0000-0000-0000-000000000001'; b uuid:='10000000-0000-0000-0000-000000000002'; mid uuid; aid uuid; h text; p jsonb:='{"objective":"sum","tasks":[{"id":"a","tool":"math.sum","input":{"values":[12,25,8]}}]}'; r text; f record;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  FOR f IN SELECT oid FROM pg_proc WHERE pronamespace='eternyx_agent_private'::regnamespace LOOP
   IF has_function_privilege(r,f.oid,'EXECUTE') THEN RAISE EXCEPTION 'function privilege leaked'; END IF;
  END LOOP;
 END LOOP;
 IF NOT eternyx_agent_private.validate_manifest(p) THEN RAISE EXCEPTION 'valid manifest denied'; END IF;
 IF eternyx_agent_private.validate_manifest('{"objective":"sum","tasks":[{"id":"a","tool":"shell.exec","input":{}}]}') OR eternyx_agent_private.validate_manifest('{"objective":"sum","tasks":[{"id":"a","tool":"math.sum","input":{"values":[1.5]}}]}') OR eternyx_agent_private.validate_manifest('{"objective":"sum","tasks":[{"id":"a","tool":"math.sum","input":{"values":[1]}},{"id":"a","tool":"math.sum","input":{"values":[2]}}]}') OR eternyx_agent_private.validate_manifest('{"objective":"sum","tasks":null}') OR eternyx_agent_private.validate_manifest(NULL) THEN RAISE EXCEPTION 'invalid manifest accepted'; END IF;
 mid:=eternyx_agent_private.create_review(a,p); h:=eternyx_agent_private.manifest_digest(p);
 BEGIN PERFORM eternyx_agent_private.approve_review(b,mid,h,60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.approve_review(a,mid,repeat('b',64),60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.approve_review(a,mid,h,301); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'INVALID_TTL' THEN RAISE; END IF; END;
 aid:=eternyx_agent_private.approve_review(a,mid,h,60);
 BEGIN PERFORM eternyx_agent_private.approve_review(a,mid,h,60); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'REVIEW_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.claim_execution(b,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,gen_random_uuid(),h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
 IF eternyx_agent_private.claim_execution(a,mid,aid,h) IS DISTINCT FROM p THEN RAISE EXCEPTION 'claim manifest mismatch'; END IF;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
 BEGIN PERFORM eternyx_agent_private.cancel_review(a,mid); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CANCEL_DENIED' THEN RAISE; END IF; END;
 PERFORM eternyx_agent_private.fail_execution(a,mid,aid);
 IF (SELECT state FROM eternyx_agent_private.missions WHERE id=mid)<>'failed' OR (SELECT state FROM eternyx_agent_private.approvals WHERE id=aid)<>'consumed' OR (SELECT count(*) FROM eternyx_agent_private.audit_events WHERE mission_id=mid)<>4 THEN RAISE EXCEPTION 'invalid terminal state'; END IF;
 mid:=eternyx_agent_private.create_review(a,p); aid:=eternyx_agent_private.approve_review(a,mid,h,60);
 PERFORM eternyx_agent_private.cancel_review(a,mid);
 IF (SELECT state FROM eternyx_agent_private.approvals WHERE id=aid)<>'revoked' THEN RAISE EXCEPTION 'revocation missing'; END IF;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
 mid:=eternyx_agent_private.create_review(a,p); aid:=eternyx_agent_private.approve_review(a,mid,h,60);
 UPDATE eternyx_agent_private.approvals SET issued_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=aid;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_EXPIRED' THEN RAISE; END IF; END;
 IF (SELECT state FROM eternyx_agent_private.approvals WHERE id=aid)<>'active' THEN RAISE EXCEPTION 'expired claim changed grant'; END IF;
 mid:=eternyx_agent_private.create_review(a,p); aid:=eternyx_agent_private.approve_review(a,mid,h,60);
 UPDATE eternyx_agent_private.missions SET manifest=jsonb_set(manifest,'{objective}','"changed"') WHERE id=mid;
 BEGIN PERFORM eternyx_agent_private.claim_execution(a,mid,aid,h); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CLAIM_DENIED' THEN RAISE; END IF; END;
END $$;
ROLLBACK;
SELECT 'Agent lifecycle acceptance passed' AS result;
