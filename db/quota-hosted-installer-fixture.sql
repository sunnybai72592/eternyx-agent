-- Disposable PostgreSQL CI only. Never apply to the hosted project.
CREATE ROLE eternyx_quota_restricted_installer NOLOGIN NOSUPERUSER CREATEROLE NOCREATEDB BYPASSRLS NOINHERIT;
DO $$ BEGIN
 EXECUTE format('GRANT CREATE ON DATABASE %I TO eternyx_quota_restricted_installer',current_database());
END $$;
