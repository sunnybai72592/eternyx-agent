-- Disposable PostgreSQL 17 CI only. Never apply to a hosted project.
CREATE ROLE eternyx_quota_rehearsal_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE eternyx_quota_rehearsal_agent NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
CREATE ROLE eternyx_quota_rehearsal_universe NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
CREATE ROLE eternyx_quota_rehearsal_reviewer NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
DO $$ BEGIN
 EXECUTE format('GRANT CREATE ON DATABASE %I TO eternyx_quota_rehearsal_owner',current_database());
END $$;
-- Exercise explicit revocations against hostile creation defaults.
ALTER DEFAULT PRIVILEGES FOR ROLE eternyx_quota_rehearsal_owner GRANT SELECT ON TABLES TO anon,authenticated,service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE eternyx_quota_rehearsal_owner GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role;
