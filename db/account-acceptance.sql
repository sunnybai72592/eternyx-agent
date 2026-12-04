\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE r text;
BEGIN
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_account','USAGE') OR has_table_privilege(r,'eternyx_agent_account.profiles','SELECT,INSERT,UPDATE,DELETE') THEN RAISE EXCEPTION 'dormant account privileges leaked'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid='eternyx_agent_account.profiles'::regclass AND relrowsecurity AND relforcerowsecurity) THEN RAISE EXCEPTION 'RLS missing'; END IF;
END $$;
-- Prospective activation grants, ONLY in this rollback-only test.
GRANT USAGE ON SCHEMA eternyx_agent_account TO authenticated;
GRANT SELECT ON eternyx_agent_account.profiles TO authenticated;
GRANT INSERT(display_name,theme),UPDATE(display_name,theme) ON eternyx_agent_account.profiles TO authenticated;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"10000000-0000-0000-0000-000000000001","is_anonymous":false}',true);
INSERT INTO eternyx_agent_account.profiles(display_name,theme) VALUES('Owner A','dark');
DO $$
BEGIN
 IF (SELECT count(*) FROM eternyx_agent_account.profiles)<>1 THEN RAISE EXCEPTION 'own read failed'; END IF;
 IF (SELECT user_id FROM eternyx_agent_account.profiles)<>'10000000-0000-0000-0000-000000000001'::uuid THEN RAISE EXCEPTION 'owner binding failed'; END IF;
 UPDATE eternyx_agent_account.profiles SET theme='light';
 IF (SELECT theme FROM eternyx_agent_account.profiles)<>'light' THEN RAISE EXCEPTION 'own update failed'; END IF;
 BEGIN
  UPDATE eternyx_agent_account.profiles SET user_id='10000000-0000-0000-0000-000000000002'; RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  UPDATE eternyx_agent_account.profiles SET created_at=now(); RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  INSERT INTO eternyx_agent_account.profiles(user_id,display_name) VALUES('10000000-0000-0000-0000-000000000002','forged'); RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  DELETE FROM eternyx_agent_account.profiles; RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  UPDATE eternyx_agent_account.profiles SET theme='fake'; RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  UPDATE eternyx_agent_account.profiles SET display_name=repeat('x',161); RAISE EXCEPTION 'TEST_FAILURE';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF has_schema_privilege(current_user,'eternyx_agent_private','USAGE') THEN RAISE EXCEPTION 'execution schema exposed'; END IF;
END $$;
SELECT set_config('request.jwt.claims','{"sub":"10000000-0000-0000-0000-000000000002","is_anonymous":false,"user_metadata":{"admin":true,"owner_id":"10000000-0000-0000-0000-000000000001"}}',true);
DO $$
DECLARE n integer;
BEGIN
 IF EXISTS(SELECT FROM eternyx_agent_account.profiles) THEN RAISE EXCEPTION 'cross-owner read'; END IF;
 UPDATE eternyx_agent_account.profiles SET theme='dark' WHERE user_id='10000000-0000-0000-0000-000000000001';
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>0 THEN RAISE EXCEPTION 'cross-owner update'; END IF;
END $$;
INSERT INTO eternyx_agent_account.profiles(display_name) VALUES('Owner B');
DO $$ BEGIN IF (SELECT count(*) FROM eternyx_agent_account.profiles)<>1 OR (SELECT theme FROM eternyx_agent_account.profiles)<>'system' THEN RAISE EXCEPTION 'owner B defaults'; END IF; END $$;
-- Anonymous, missing and malformed claims must deny even with a valid subject.
DO $$
DECLARE claims text; n integer;
BEGIN
 FOREACH claims IN ARRAY ARRAY[
 '{"sub":"10000000-0000-0000-0000-000000000001","is_anonymous":true}',
 '{"sub":"10000000-0000-0000-0000-000000000001"}',
 '{"sub":"10000000-0000-0000-0000-000000000001","is_anonymous":"false"}',
 '{"is_anonymous":false}'
 ] LOOP
  PERFORM set_config('request.jwt.claims',claims,true);
  IF EXISTS(SELECT FROM eternyx_agent_account.profiles) THEN RAISE EXCEPTION 'claim read leaked'; END IF;
  UPDATE eternyx_agent_account.profiles SET theme='dark';
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>0 THEN RAISE EXCEPTION 'claim update leaked'; END IF;
  BEGIN INSERT INTO eternyx_agent_account.profiles(display_name) VALUES('Denied'); RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
END $$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN BEGIN PERFORM count(*) FROM eternyx_agent_account.profiles; RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$;
RESET ROLE;
SET LOCAL ROLE service_role;
DO $$ BEGIN BEGIN PERFORM count(*) FROM eternyx_agent_account.profiles; RAISE EXCEPTION 'TEST_FAILURE'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM eternyx_agent_account.profiles)<>2 OR (SELECT theme FROM eternyx_agent_account.profiles WHERE user_id='10000000-0000-0000-0000-000000000001')<>'light' THEN RAISE EXCEPTION 'unexpected mutation'; END IF;
END $$;
DELETE FROM auth.users WHERE id='10000000-0000-0000-0000-000000000001';
DO $$ BEGIN IF (SELECT count(*) FROM eternyx_agent_account.profiles)<>1 THEN RAISE EXCEPTION 'account cleanup failed'; END IF; END $$;
ROLLBACK;
DO $$ BEGIN IF has_schema_privilege('authenticated','eternyx_agent_account','USAGE') OR EXISTS(SELECT FROM eternyx_agent_account.profiles) THEN RAISE EXCEPTION 'test grants or fixtures survived rollback'; END IF; END $$;
SELECT 'Agent account RLS acceptance passed' AS result;
