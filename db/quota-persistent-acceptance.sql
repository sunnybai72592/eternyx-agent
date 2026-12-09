\set ON_ERROR_STOP on
BEGIN;
DO $$ DECLARE r text; f record; t record; BEGIN
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_intelligence_quota' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)<>4 THEN RAISE EXCEPTION 'RLS mismatch'; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='eternyx_intelligence_quota_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole) THEN RAISE EXCEPTION 'unsafe owner'; END IF;
 IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_intelligence_quota')<>1 THEN RAISE EXCEPTION 'unexpected function count'; END IF;
 IF EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_intelligence_quota' AND (p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog'],false))) THEN RAISE EXCEPTION 'unsafe function'; END IF;
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator'] LOOP
  IF pg_has_role(r,'eternyx_intelligence_quota_owner','MEMBER') OR has_schema_privilege(r,'eternyx_intelligence_quota','USAGE,CREATE') THEN RAISE EXCEPTION 'schema or membership leak'; END IF;
  FOR t IN SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_intelligence_quota' AND c.relkind='r' LOOP
   IF has_table_privilege(r,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'table ACL leak'; END IF;
  END LOOP;
  FOR f IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eternyx_intelligence_quota' LOOP
   IF has_function_privilege(r,f.oid,'EXECUTE') THEN RAISE EXCEPTION 'routine ACL leak'; END IF;
  END LOOP;
 END LOOP;
END $$;
SET LOCAL ROLE eternyx_intelligence_quota_owner;
DO $$ DECLARE p uuid:=gen_random_uuid(); q uuid:=gen_random_uuid(); tenant uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid(); k uuid:=gen_random_uuid(); x jsonb; BEGIN
 IF (SELECT mode FROM eternyx_intelligence_quota.gate)<>'dormant' OR EXISTS(SELECT FROM eternyx_intelligence_quota.principals) OR EXISTS(SELECT FROM eternyx_intelligence_quota.attempts) OR EXISTS(SELECT FROM eternyx_intelligence_quota.events) THEN RAISE EXCEPTION 'not empty/dormant'; END IF;
 BEGIN UPDATE eternyx_intelligence_quota.gate SET mode='live'; RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO eternyx_intelligence_quota.principals(id,product,tenant_id,actor_id) VALUES(p,'agent',tenant,actor);
 IF eternyx_intelligence_quota.assess_internal(p,k,0)->>'reason'<>'QUOTA_PRINCIPAL_DENIED' THEN RAISE EXCEPTION 'disabled principal admitted'; END IF;
 UPDATE eternyx_intelligence_quota.principals SET enabled=true WHERE id=p;
 INSERT INTO eternyx_intelligence_quota.principals VALUES(q,'universe',tenant,actor,true);
 x:=eternyx_intelligence_quota.assess_internal(p,k,0);
 IF x IS DISTINCT FROM '{"allowed":false,"externalDispatch":false,"reason":"QUOTA_DORMANT","costMicroUsd":null}'::jsonb THEN RAISE EXCEPTION 'dormant boundary'; END IF;
 IF eternyx_intelligence_quota.assess_internal(p,k,1)->>'reason'<>'QUOTA_ADMISSION_DENIED' THEN RAISE EXCEPTION 'budget boundary'; END IF;
 BEGIN INSERT INTO eternyx_intelligence_quota.attempts(principal_id,product,tenant_id,actor_id,request_key,reserved_at,state) VALUES(p,'universe',tenant,actor,k,clock_timestamp(),'reserved'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 INSERT INTO eternyx_intelligence_quota.attempts(principal_id,product,tenant_id,actor_id,request_key,reserved_at,state) VALUES(p,'agent',tenant,actor,k,clock_timestamp(),'reserved');
 IF eternyx_intelligence_quota.assess_internal(p,k,0)->>'reason'<>'QUOTA_DUPLICATE_REQUEST' THEN RAISE EXCEPTION 'duplicate boundary'; END IF;
 IF eternyx_intelligence_quota.assess_internal(q,gen_random_uuid(),0)->>'reason'<>'QUOTA_CONCURRENCY_LIMIT' THEN RAISE EXCEPTION 'shared concurrency boundary'; END IF;
 UPDATE eternyx_intelligence_quota.attempts SET state='uncertain';
 IF eternyx_intelligence_quota.assess_internal(q,gen_random_uuid(),0)->>'reason'<>'QUOTA_RECONCILIATION_REQUIRED' THEN RAISE EXCEPTION 'uncertain boundary'; END IF;
 BEGIN UPDATE eternyx_intelligence_quota.attempts SET cost_micro=0; RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;
SELECT 'Persistent dormant quota acceptance passed' AS result;
