\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE r text; t text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_private','USAGE') OR has_schema_privilege(r,'eternyx_agent_private','CREATE') THEN RAISE EXCEPTION 'schema leaked: %',r; END IF;
  FOREACH t IN ARRAY ARRAY['missions','memory','approvals','receipts','audit_events'] LOOP
   IF has_table_privilege(r,'eternyx_agent_private.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'table leaked: % %',r,t; END IF;
  END LOOP;
 END LOOP;
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='eternyx_agent_private' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)<>5 THEN RAISE EXCEPTION 'RLS missing'; END IF;
 IF EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='eternyx_agent_private') THEN RAISE EXCEPTION 'unexpected policy'; END IF;
END $$;
INSERT INTO eternyx_agent_private.missions(id,owner_id,objective,manifest,review_hash) VALUES
('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','test','{}',repeat('a',64));
INSERT INTO eternyx_agent_private.approvals(id,owner_id,mission_id,review_hash,expires_at) VALUES
('30000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001',repeat('a',64),now()+interval '1 minute');
INSERT INTO eternyx_agent_private.receipts(owner_id,mission_id,approval_id,task_id,tool,input_hash,output_hash,output) VALUES
('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','task1','math.sum',repeat('a',64),repeat('b',64),'{"sum":45}');
INSERT INTO eternyx_agent_private.memory(owner_id,kind,title,body) VALUES ('10000000-0000-0000-0000-000000000001','note','Test','Synthetic only');
INSERT INTO eternyx_agent_private.audit_events(owner_id,mission_id,event) VALUES ('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','reviewed');
DO $$
BEGIN
 BEGIN
  INSERT INTO eternyx_agent_private.approvals(owner_id,mission_id,review_hash,expires_at) VALUES ('10000000-0000-0000-0000-000000000002','20000000-0000-0000-0000-000000000001',repeat('a',64),now()+interval '1 minute');
  RAISE EXCEPTION 'cross owner approval accepted';
 EXCEPTION WHEN foreign_key_violation OR unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.approvals(owner_id,mission_id,review_hash,expires_at,state) VALUES ('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001',repeat('b',64),now()+interval '1 minute','revoked');
  RAISE EXCEPTION 'wrong hash accepted';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.approvals(owner_id,mission_id,review_hash,expires_at) VALUES ('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001',repeat('a',64),now()+interval '1 minute');
  RAISE EXCEPTION 'duplicate active approval accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.approvals(owner_id,mission_id,review_hash,expires_at,state) VALUES ('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001',repeat('a',64),now()+interval '6 minutes','revoked');
  RAISE EXCEPTION 'invalid TTL accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.receipts(owner_id,mission_id,approval_id,task_id,tool,input_hash,output_hash,output) VALUES ('10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','task2','shell.exec',repeat('a',64),repeat('b',64),'{}');
  RAISE EXCEPTION 'external tool accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.memory(owner_id,kind,title,body) VALUES ('10000000-0000-0000-0000-000000000001','note','test',repeat('x',4097));
  RAISE EXCEPTION 'oversized memory accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_private.receipts(owner_id,mission_id,approval_id,task_id,tool,input_hash,output_hash,output) VALUES ('10000000-0000-0000-0000-000000000002','20000000-0000-0000-0000-000000000001','30000000-0000-0000-0000-000000000001','task2','math.sum',repeat('a',64),repeat('b',64),'{}');
  RAISE EXCEPTION 'cross owner receipt accepted';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
END $$;
-- Defense-in-depth RLS test: temporary grants to an isolated test role.
CREATE ROLE agent_rls_probe NOLOGIN;
GRANT USAGE ON SCHEMA eternyx_agent_private TO agent_rls_probe;
GRANT SELECT,INSERT ON eternyx_agent_private.memory TO agent_rls_probe;
SET LOCAL ROLE agent_rls_probe;
DO $$
BEGIN
 IF (SELECT count(*) FROM eternyx_agent_private.memory)<>0 THEN RAISE EXCEPTION 'RLS read leaked'; END IF;
 BEGIN
  INSERT INTO eternyx_agent_private.memory(owner_id,kind,title,body) VALUES ('10000000-0000-0000-0000-000000000001','note','test','denied');
  RAISE EXCEPTION 'RLS write accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
DELETE FROM auth.users WHERE id='10000000-0000-0000-0000-000000000001';
DO $$
BEGIN
 IF EXISTS(SELECT FROM eternyx_agent_private.missions) OR EXISTS(SELECT FROM eternyx_agent_private.memory) OR EXISTS(SELECT FROM eternyx_agent_private.approvals) OR EXISTS(SELECT FROM eternyx_agent_private.receipts) OR EXISTS(SELECT FROM eternyx_agent_private.audit_events) THEN RAISE EXCEPTION 'cascade failed'; END IF;
END $$;
ROLLBACK;
SELECT 'Agent dormant PostgreSQL acceptance passed' AS result;
