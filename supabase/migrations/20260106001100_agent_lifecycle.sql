-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-lifecycle-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The mission lifecycle plane: one status for a mission, and the history of
-- who moved it there.
--
-- A mission's state is written in three places: the mission plane's thread
-- status, the execution plane's state, and the ledger's mission state. The
-- lifecycle does not keep a fourth copy of that truth — the status is
-- *derived* from those records by one rule (`src/muse/mission-lifecycle.mjs`).
-- What this schema keeps is the two things the records cannot answer:
--
--   * a **claim** — who holds the mission's lifecycle right now, and with
--     what **fence**. The fence is monotonic per mission, so a host that was
--     displaced cannot come back and advance the mission with an old token:
--     it is locked out rather than merely slow;
--
--   * a **transition** — the history of what the lifecycle was asked to do:
--     where the mission was, where it was sent, by whom, and when. The
--     history is a record of what happened, not the truth about where the
--     mission is: the truth is always the derived status.
--
-- The rows are bound to an **account** as well as to an actor and a tenant.
-- The account is the person the mission belongs to; another account in the
-- same tenant cannot see it, even though it shares the tenant. The account id
-- comes from the session, not from the caller.
--
-- The tables are private to the Agent: no API role holds usage on the schema
-- and no API role holds a privilege on a table in it. The revokes of the
-- *objects* are at the end of this file, after the objects exist — a revoke
-- on a table that does not exist yet is a revoke on nothing.
--
-- What this does not close: this is a record of moves, not a state machine
-- that holds the truth. A derived status is a reading of the other records
-- at one moment, and an advance touches the record that owns it — the other
-- records are read, not written, so a mission's records are not moved
-- together in one transaction. The history says what was asked for; it does
-- not prove the record moved, and it is not a substitute for the records it
-- points at. It does not decide what a mission's status should be, and it
-- says nothing about a mission's quality or its cost.
CREATE SCHEMA eternyx_agent_lifecycle;
REVOKE ALL ON SCHEMA eternyx_agent_lifecycle FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_lifecycle FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_lifecycle REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- Who holds the mission's lifecycle, and with what fence. One row per
-- mission: the fence is the row's history, so it is monotonic.
CREATE TABLE eternyx_agent_lifecycle.claims (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  worker text NOT NULL CHECK(octet_length(worker) BETWEEN 1 AND 64),
  fence_token bigint NOT NULL CHECK(fence_token > 0),
  expires_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, account_id, mission_id)
);

-- The history of what the lifecycle was asked to do. Append-only.
CREATE TABLE eternyx_agent_lifecycle.transitions (
  id bigserial PRIMARY KEY,
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  seq bigint NOT NULL CHECK(seq > 0),
  from_status text NOT NULL,
  to_status text NOT NULL,
  worker text NOT NULL CHECK(octet_length(worker) BETWEEN 1 AND 64),
  fence_token bigint NOT NULL CHECK(fence_token > 0),
  at_ms bigint NOT NULL,
  UNIQUE (actor, tenant, account_id, mission_id, seq)
);

-- The objects exist now, so the objects can be revoked.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_lifecycle FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_lifecycle FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_lifecycle FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_lifecycle FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC;
