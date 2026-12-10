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
-- The stand-in is idempotent so that it can also be applied to a long lived
-- managed rehearsal database, not only to a throwaway local instance. A
-- managed database outlives the run that provisioned it, and a second apply
-- must not fail merely because the platform shape already exists.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY);
INSERT INTO auth.users VALUES ('10000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
$$;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT nullif(auth.jwt()->>'sub','')::uuid
$$;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.jwt(),auth.uid() TO authenticated;
-- The stand-in owner must be able to assume the platform roles, because the
-- hosted acceptance scripts switch into anon, authenticated and service_role
-- to prove that the policies deny the wrong actor. On a hosted project the
-- owner already holds these memberships. Here they are granted explicitly so
-- the same acceptance scripts run unchanged on a managed rehearsal database.
GRANT anon, authenticated, service_role TO CURRENT_USER;
-- Hostile default grants simulate a provider default that already exposed
-- every table to the API roles. The migrations must revoke them again.
ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO anon, authenticated, service_role;
