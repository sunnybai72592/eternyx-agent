-- Disposable PostgreSQL CI only. Never apply to the hosted project.
-- Model the missing managed API gateway principal without login credentials.
CREATE ROLE authenticator NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
-- Exercise role switching without ambient privilege inheritance.
GRANT anon, authenticated, service_role TO authenticator WITH INHERIT FALSE, SET TRUE;
CREATE ROLE eternyx_quota_restricted_installer NOLOGIN NOSUPERUSER CREATEROLE NOCREATEDB BYPASSRLS NOINHERIT;
DO $$ BEGIN
 EXECUTE format('GRANT CREATE ON DATABASE %I TO eternyx_quota_restricted_installer',current_database());
END $$;
