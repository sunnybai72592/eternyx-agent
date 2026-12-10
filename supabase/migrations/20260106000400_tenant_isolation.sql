-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-tenant-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- Tenant separation is the question the rest of the hosted posture cannot
-- answer on its own. Every other Agent schema is private and unreachable
-- through the API, so the hosted project exposes no Agent table at all. That
-- is the right default, but it also means that "the tenants cannot read each
-- other's rows" has never been proved, because there are no rows and no path
-- to them.
--
-- This candidate adds the smallest thing that can prove it: one Agent-owned
-- table whose rows are bound to a tenant, and a row level security policy
-- that admits a row only when the session's tenant claim matches the row's
-- tenant. The separation lives in the database, not in the application, so a
-- bug in the application that forgets to filter by tenant still cannot return
-- another tenant's row.
--
-- The rules are the same three the hosted posture already uses:
--
--   1. The schema is private. No API role holds usage on it and no API role
--      holds a table privilege on it. The table is reached by the Agent
--      runtime, not by the public REST surface.
--   2. Row level security is enabled *and* forced, so the owner of the table
--      is subject to the policy too, and the policy is the only way in.
--   3. The policy is an equality against the session tenant claim. A session
--      with no claim, or with a claim that is not a uuid, matches no row, so
--      a missing claim is a denial rather than a default-allow.
--
-- The table is dormant: no grants, no policies beyond this one, no workers
-- and no credentials. Activation is a separate reviewed step.
CREATE SCHEMA eternyx_agent_tenant;
REVOKE ALL ON SCHEMA eternyx_agent_tenant FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_tenant REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

-- One tenant-scoped record. The tenant is part of the row, never a column
-- the caller may leave out, because a row without a tenant has no owner and
-- therefore no separation.
CREATE TABLE eternyx_agent_tenant.records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9._-]{0,63}$'),
  body jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tenant_records_tenant_time ON eternyx_agent_tenant.records(tenant_id, created_at);

-- The separation policy. A row is visible only to the session that claims
-- the same tenant, and a row may only be written under that same claim.
-- current_setting is read with the missing_ok flag, so a session that never
-- set the claim gets NULL and matches nothing.
CREATE POLICY tenant_isolation ON eternyx_agent_tenant.records
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE eternyx_agent_tenant.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_tenant.records FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_tenant FROM PUBLIC, anon, authenticated, service_role;
