-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/privilege-hardening-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- Forward hardening for the schemas that are already applied.
--
-- Each Agent schema's own candidate revokes the API roles' privileges on the
-- objects it creates, and the mission, identity and lease candidates now do
-- the same for the tables, sequences and views they create. A database that
-- was migrated *before* those revocations were added still holds the
-- privileges the platform's default privileges handed out at the time: a
-- managed database may grant `SELECT` on a new view to `anon`,
-- `authenticated` and `service_role`, and it may grant privileges on a new
-- table to the same roles.
--
-- This migration is the forward fix for those databases. It is written to be
-- applied to a database where the schemas already exist:
--
--   * every Agent schema is revoked from PUBLIC and from the API roles;
--   * every table, view, sequence and function in every Agent schema is
--     revoked from PUBLIC and from the API roles;
--   * the default privileges of every Agent schema are revoked, so an object
--     created later does not get the privilege back;
--   * the Agent's own role keeps everything it owns — nothing here takes a
--     privilege away from the role the Agent runs as.
--
-- The revokes are written so that they are safe on a database whose roles are
-- not the platform's: a role that does not exist is skipped rather than
-- failing the migration. PUBLIC is revoked unconditionally, so the privacy
-- property does not depend on those roles existing.
--
-- The list of schemas is **read from the database** rather than written down
-- here. A hard-coded list is a list that goes stale: a schema added later is
-- created with its own revocations, but a database that already held it
-- before those revocations existed would keep them, and this migration — the
-- forward fix — would not reach it. Reading the catalogue means every Agent
-- schema that is present is hardened, including the ones that did not exist
-- when this file was written.
--
-- What this does not close: this migration takes privileges away, it does not
-- verify that the database was in a bad state before it ran, and it does not
-- check the HTTP surface in front of the database — the API isolation drill
-- does both. It does not create the schemas it hardens: a database that has
-- never been migrated still needs the earlier migrations, and a database whose
-- schemas do not exist is left alone rather than half-created.
DO $$
DECLARE
  schema_name text;
  role_name text;
BEGIN
  FOR schema_name IN
    SELECT nspname FROM pg_namespace WHERE nspname LIKE 'eternyx\_agent\_%' ORDER BY nspname
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA %I FROM PUBLIC', schema_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', schema_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', schema_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM PUBLIC', schema_name);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON ROUTINES FROM PUBLIC', schema_name);
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        CONTINUE;
      END IF;
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', schema_name, role_name);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', schema_name, role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', schema_name, role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', schema_name, role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA %I FROM %I', schema_name, role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', schema_name, role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', schema_name, role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', schema_name, role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON ROUTINES FROM %I', schema_name, role_name);
    END LOOP;
  END LOOP;
END
$$;
