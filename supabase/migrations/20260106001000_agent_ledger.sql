-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/ledger-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The hosted cost ledger: the money trail, in a place two hosts can both
-- reach.
--
-- The local ledger (`src/cost-ledger.mjs`) is one SQLite file on one machine.
-- It enforces the financial limits — a mission's ceiling, a reservation, a
-- settlement — outside model control, so a prompt cannot raise a limit or
-- silence a spend. But a file on one machine is a ledger that only that
-- machine can enforce, and the mission's own charges live in a hosted
-- database, so the two are reconciled by a comparison rather than by one
-- table.
--
-- This schema is that ledger in the same place as the mission's charges:
--
--   * a **mission row** holds the account that owns the money, the mission it
--     belongs to, the ceiling (established once and never raised), what is
--     reserved, what is settled, and the state of the account
--     (`open`, `settled` or `cancelled`);
--
--   * a **charge row** is one immutable entry in the money trail: a
--     reservation, a settlement or a release, with the amount and the time.
--     Charges are append-only. The state is a sum of the trail, not a
--     replacement for it, so the trail always accounts for the whole
--     reservation.
--
-- Amounts are integer micro-USD. No float rounding can produce a partial or a
-- negative charge, and the checks below refuse a negative or a zero amount
-- where a positive one is required.
--
-- The rows are bound to an **account** as well as to an actor and a tenant.
-- The account is the person whose money it is: another account in the same
-- tenant cannot see it, even though it shares the tenant. The account id
-- comes from the session, not from the caller.
--
-- The tables are private to the Agent: no API role holds usage on the schema
-- and no API role holds a privilege on a table in it. The revokes of the
-- *objects* are at the end of this file, after the objects exist — a revoke
-- on a table that does not exist yet is a revoke on nothing.
--
-- What this does not close: this is where the money is recorded, not the
-- thing that pays for it. Nothing here settles an invoice with a provider, so
-- the amount the ledger settles is the amount the agent *claims* it spent, and
-- a drift between that claim and a provider's bill is outside this schema.
-- It does not encrypt the rows at rest and it has no retention policy. It
-- does not make the local ledger and this one interchangeable: they share the
-- rules, but the local file is still the local file, and a mission that only
-- ever touched the local ledger is not in this table.
CREATE SCHEMA eternyx_agent_ledger;
REVOKE ALL ON SCHEMA eternyx_agent_ledger FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_ledger FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_ledger REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- One mission's money. The ceiling is established once and can never be
-- raised later; the state is one of the three the local ledger knows.
CREATE TABLE eternyx_agent_ledger.missions (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  ceiling_micro bigint NOT NULL CHECK(ceiling_micro >= 0),
  reserved_micro bigint NOT NULL CHECK(reserved_micro >= 0),
  settled_micro bigint NOT NULL CHECK(settled_micro >= 0),
  state text NOT NULL CHECK(state IN ('open','settled','cancelled')),
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, account_id, mission_id)
);

-- The money trail. Append-only: a reservation, a settlement or a release.
CREATE TABLE eternyx_agent_ledger.charges (
  id bigserial PRIMARY KEY,
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  amount_micro bigint NOT NULL CHECK(amount_micro > 0),
  kind text NOT NULL CHECK(kind IN ('reserved','settled','released')),
  at_ms bigint NOT NULL
);
CREATE INDEX ledger_charge_mission
  ON eternyx_agent_ledger.charges(actor, tenant, account_id, mission_id, id);

-- The objects exist now, so the objects can be revoked.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_ledger FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_ledger FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_ledger FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_ledger FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_ledger FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_ledger FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_ledger FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_ledger FROM PUBLIC;
