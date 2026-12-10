-- Hosted preflight: read-only posture assertions for a deployed Agent schema.
--
-- This script makes no change. Run it against the dedicated Agent project
-- after a migration and before any activation review. It asserts that the
-- schemas exist with the reviewed posture and that no privilege leaked to the
-- API roles.
\set ON_ERROR_STOP on
DO $$
DECLARE r text; t text; n bigint;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='eternyx_agent_supervised') THEN
  RAISE EXCEPTION 'supervised schema missing';
 END IF;
 -- No API role may hold a privilege on the supervised runtime.
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF has_schema_privilege(r,'eternyx_agent_supervised','USAGE') OR has_schema_privilege(r,'eternyx_agent_supervised','CREATE') THEN
   RAISE EXCEPTION 'supervised schema leaked to %',r;
  END IF;
  FOREACH t IN ARRAY ARRAY['objectives','task_checkpoints','cancellations','slots'] LOOP
   IF has_table_privilege(r,'eternyx_agent_supervised.'||t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'supervised table leaked to % %',r,t;
   END IF;
  END LOOP;
 END LOOP;
 -- The supervised runtime is default deny and unreachable through the API.
 IF (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
     WHERE s.nspname='eternyx_agent_supervised' AND c.relkind='r'
       AND c.relrowsecurity AND c.relforcerowsecurity)<>4 THEN
  RAISE EXCEPTION 'supervised RLS not enabled and forced';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='eternyx_agent_supervised') THEN
  RAISE EXCEPTION 'unexpected supervised policy';
 END IF;
 IF (SELECT count(*) FROM eternyx_agent_supervised.slots)<>2 THEN
  RAISE EXCEPTION 'slot count is not two';
 END IF;
  -- The account schema exists only when it has been deployed.
  IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='eternyx_agent_account') THEN
   IF NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
       WHERE s.nspname='eternyx_agent_account' AND c.relname='profiles'
         AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'account RLS not enabled and forced';
   END IF;
   n:=(SELECT count(*) FROM pg_policies WHERE schemaname='eternyx_agent_account');
   IF n>3 THEN RAISE EXCEPTION 'unexpected account policies: %',n; END IF;
  END IF;
  -- The cross-host lease schema exists only when it has been deployed.
  IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='eternyx_agent_lease') THEN
   IF (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
       WHERE s.nspname='eternyx_agent_lease' AND c.relkind='r'
         AND c.relrowsecurity AND c.relforcerowsecurity)<>3 THEN
    RAISE EXCEPTION 'lease RLS not enabled and forced';
   END IF;
   IF EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='eternyx_agent_lease') THEN
    RAISE EXCEPTION 'unexpected lease policy';
   END IF;
   FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_schema_privilege(r,'eternyx_agent_lease','USAGE') OR has_schema_privilege(r,'eternyx_agent_lease','CREATE') THEN
     RAISE EXCEPTION 'lease schema leaked to %',r;
    END IF;
   END LOOP;
  END IF;
  -- The tenant schema exists only when it has been deployed.
  IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='eternyx_agent_tenant') THEN
   IF (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
       WHERE s.nspname='eternyx_agent_tenant' AND c.relkind='r'
         AND c.relrowsecurity AND c.relforcerowsecurity)<>1 THEN
    RAISE EXCEPTION 'tenant RLS not enabled and forced';
   END IF;
   IF (SELECT count(*) FROM pg_policies WHERE schemaname='eternyx_agent_tenant')<>1 THEN
    RAISE EXCEPTION 'unexpected tenant policy count';
   END IF;
   FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_schema_privilege(r,'eternyx_agent_tenant','USAGE') OR has_schema_privilege(r,'eternyx_agent_tenant','CREATE') THEN
     RAISE EXCEPTION 'tenant schema leaked to %',r;
    END IF;
    IF has_table_privilege(r,'eternyx_agent_tenant.records','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
     RAISE EXCEPTION 'tenant table leaked to %',r;
    END IF;
   END LOOP;
  END IF;
  RAISE NOTICE 'hosted preflight passed';
END $$;
SELECT 'Hosted preflight passed' AS result;
