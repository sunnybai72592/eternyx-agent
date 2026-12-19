-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/memory-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The personal memory plane: what the agent remembers about the person it
-- works for, in a place two hosts can both reach.
--
-- The local memory (`src/muse/memory.mjs`) is one SQLite file on one machine.
-- It holds two different kinds of record, and the difference matters:
--
--   * a **profile fact** is a current value about the user ("timezone =
--     Asia/Kolkata"). It is mutable by nature: a fact can change, so it is a
--     current value with its source and the time it was last said;
--
--   * an **episode** is what a past run actually did. It is append-only and
--     hash-chained: each episode commits to its predecessor, so a record that
--     was edited is visible rather than merely improbable.
--
-- Neither record is a place to keep a capability, a credential or an
-- authority. The planner receives memory as context only, and the plan it
-- returns is still validated against the closed schema before anything runs.
-- Remembered content cannot define a tool or widen a scope.
--
-- The rows are bound to an **account** as well as to an actor and a tenant.
-- The account is the person: a memory belongs to one person's account, and
-- another account in the same tenant cannot see it, even though it shares the
-- tenant. The account id comes from the session, not from the caller.
--
-- The tables are private to the Agent: no API role holds usage on the schema
-- and no API role holds a privilege on a table in it. The revokes of the
-- *objects* are at the end of this file, after the objects exist — a revoke
-- on a table that does not exist yet is a revoke on nothing.
--
-- What this does not close: this is a place to keep the memory, not the
-- thing that remembers. Nothing here decides what is worth remembering — the
-- orchestrator decides that, and the decision is not recorded here. It does
-- not encrypt the rows at rest, it has no retention or purge policy for a
-- person who asked to be forgotten, and it does not replicate. The recall it
-- supports is lexical and deterministic, so a paraphrase of a past objective
-- may not be found by it; a semantic projection is a later slice. It does not
-- make the local memory and this one interchangeable: the two share the
-- canonical body and the hash rule, so the same episode verifies under both,
-- but the local file is still the local file.
CREATE SCHEMA eternyx_agent_memory;
REVOKE ALL ON SCHEMA eternyx_agent_memory FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_memory FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- One profile fact: the current value of one key, for one account. The
-- account is part of the key, so two people in one tenant do not share a
-- profile, and updating a fact replaces the value rather than appending to
-- it. A profile is a current truth, not a history.
CREATE TABLE eternyx_agent_memory.profiles (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  key text NOT NULL CHECK(octet_length(key) BETWEEN 1 AND 64),
  value text NOT NULL,
  source text NOT NULL CHECK(octet_length(source) BETWEEN 1 AND 64),
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, account_id, key)
);

-- One episode: an append-only, hash-chained summary of one past run. The
-- sequence number is contiguous per account, so a missing episode is a gap
-- rather than a shorter list. The body is stored as text and not as `jsonb`,
-- because the hash covers the body's exact bytes: `jsonb` does not keep the
-- order of the keys it was given, so a body read back from `jsonb` would not
-- be the body that was hashed.
CREATE TABLE eternyx_agent_memory.episodes (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  seq bigint NOT NULL CHECK(seq > 0),
  episode_id text NOT NULL CHECK(octet_length(episode_id) BETWEEN 1 AND 64),
  thread_id text NOT NULL CHECK(octet_length(thread_id) BETWEEN 1 AND 64),
  objective text NOT NULL,
  outcome text NOT NULL,
  status text NOT NULL CHECK(status IN ('done','failed')),
  tools jsonb NOT NULL,
  digest text NOT NULL CHECK(octet_length(digest) <= 64),
  body text NOT NULL,
  hash text NOT NULL CHECK(octet_length(hash) = 64),
  prev_hash text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, account_id, seq),
  UNIQUE (actor, tenant, account_id, episode_id)
);

-- The objects exist now, so the objects can be revoked.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_memory FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_memory FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_memory FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_memory FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_memory FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_memory FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_memory FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_memory FROM PUBLIC;
