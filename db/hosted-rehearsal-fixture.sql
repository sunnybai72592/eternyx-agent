-- Disposable Supabase-shaped stand-in for a local rehearsal instance.
--
-- NOT a Supabase file and NEVER applied to a hosted project. It exists only so
-- that the generated migrations can be applied and rolled back on a throwaway
-- local PostgreSQL instance. The hosted Supabase project already provides the
-- auth schema, the anon/authenticated/service_role roles and the auth.uid()
-- and auth.jwt() functions, so a hosted migration must never create them.
--
-- The hosted auth.users has far more columns and the hosted auth.uid() and
-- auth.jwt() are trusted platform functions. This fixture is a reduced
-- stand-in and proves migration and rollback mechanics, not hosted behaviour.
\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users(id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('10000000-0000-0000-0000-000000000001');
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT nullif(auth.jwt()->>'sub','')::uuid
$$;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.jwt(),auth.uid() TO authenticated;
-- Hostile default grants simulate a provider default that already exposed
-- every table to the API roles. The migrations must revoke them again.
ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO anon, authenticated, service_role;
