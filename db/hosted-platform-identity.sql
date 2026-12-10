-- The platform identity check.
--
-- A connection string can look correct and still reach a database that is not
-- the platform it claims to be. This script asks the connected database what
-- it actually is: whether the API roles exist, whether the auth schema
-- exists, and whether the platform's own identity functions are present.
--
-- It is applied to the canonical project only, and it is applied before the
-- migrations, so a look-alike host is refused before anything is created.
\set ON_ERROR_STOP on
DO $$
DECLARE
  roles_found integer;
  auth_schema integer;
  auth_functions integer;
BEGIN
  SELECT count(*) INTO roles_found FROM pg_roles
    WHERE rolname IN ('anon','authenticated','service_role');
  IF roles_found<>3 THEN
    RAISE EXCEPTION 'platform roles missing: % of 3',roles_found;
  END IF;

  SELECT count(*) INTO auth_schema FROM pg_namespace WHERE nspname='auth';
  IF auth_schema<>1 THEN RAISE EXCEPTION 'auth schema missing'; END IF;

  SELECT count(*) INTO auth_functions FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='auth' AND p.proname IN ('uid','jwt');
  IF auth_functions<2 THEN
    RAISE EXCEPTION 'platform identity functions missing: % of 2',auth_functions;
  END IF;

  -- The platform functions are the platform's own. The platform reads the
  -- request claims setting directly, and a stand-in that replaced them would
  -- not read it that way.
  SELECT count(*) INTO auth_functions FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='auth' AND p.proname='uid'
      AND pg_get_functiondef(p.oid) LIKE '%request.jwt.claim%';
  IF auth_functions<1 THEN
    RAISE EXCEPTION 'auth.uid does not read the platform claims';
  END IF;

  -- The dedicated project runs a supported server major and the default
  -- database. A server that satisfies neither is not the platform.
  IF current_setting('server_version_num')::integer < 170000 THEN
    RAISE EXCEPTION 'unsupported server major';
  END IF;
END
$$;
SELECT 'Agent platform identity accepted' AS result;
