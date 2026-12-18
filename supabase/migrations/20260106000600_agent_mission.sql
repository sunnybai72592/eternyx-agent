-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/mission-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- Durable state is the question the local rehearsal cannot answer: a Muse
-- thread that lives in one SQLite file on one machine is not durable state, it
-- is a cache with a filename. A mission that cannot be joined across hosts
-- cannot be resumed, audited or reconciled, and the turn that recorded an
-- approval is not evidence of anything once the process that wrote it stops.
--
-- This candidate is the smallest honest mission plane:
--
--   * a mission is one row per scope, and it carries the canonical mission id
--     that the cost ledger, the audit chain and the gateway already speak;
--   * a turn is a row with a contiguous sequence number per mission and a
--     hash that commits to its predecessor, so the history is evidence rather
--     than a transcript the database merely asserts;
--   * a charge is a row keyed by a caller-supplied key, so a replay of the
--     same work charges the mission once and not twice;
--   * an audit entry is a row with its own chain, so the audit of a mission
--     can be re-verified and not only counted;
--   * every table is private to the Agent. No API role holds usage on the
--     schema and no API role holds a privilege on a table in it.
--
-- The role revokes are written so that they are safe on a database whose
-- roles are not the platform's: on a managed PostgreSQL that has no `anon`
-- or `authenticated` role, the block below simply does nothing rather than
-- failing the migration. The privacy property does not depend on those roles
-- existing: PUBLIC is revoked unconditionally, and the schema is reached by
-- the Agent's own connection and by nobody else.
--
-- What this does not close: this is a plane of record, not a deployment. The
-- schema does not make the agent's own process restartable by itself — a
-- restart drill still has to prove that the second host reads the same
-- thread, the same approvals, the same receipts and the same charges; the
-- rows are not encrypted at rest by anything in this file; there is no
-- retention policy, no archival and no purge of a mission that a person has
-- asked to be forgotten; and a single connection is a single writer, so the
-- concurrency the agent will meet in production is a separate gate.
CREATE SCHEMA eternyx_agent_mission;
REVOKE ALL ON SCHEMA eternyx_agent_mission FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON ROUTINES FROM PUBLIC;

-- The schema is private to the Agent. The role revokes for the *objects* are
-- at the end of this file, after the objects exist: a revoke on a table that
-- does not exist yet is a revoke on nothing, and the tables of this schema
-- are created below.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_mission FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_mission REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- One mission. The mission id is the join: the thread, the evidence, the
-- charges and the audit entries of one mission all carry it, so two subsystems
-- on two hosts can be joined back to the same work.
CREATE TABLE eternyx_agent_mission.missions (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  thread_id text NOT NULL CHECK(octet_length(thread_id) BETWEEN 1 AND 64),
  title text NOT NULL CHECK(octet_length(title) BETWEEN 1 AND 200),
  objective text NOT NULL CHECK(octet_length(objective) BETWEEN 1 AND 2000),
  status text NOT NULL CHECK(status IN ('open','running','waiting','done','failed')),
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor,tenant,mission_id)
);
CREATE INDEX mission_threads ON eternyx_agent_mission.missions(actor,tenant,updated_at_ms);

-- One turn of a mission. The sequence number is contiguous per mission and
-- the hash commits to the predecessor, so an edited row breaks the chain and
-- `verify` says so.
CREATE TABLE eternyx_agent_mission.turns (
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  thread_id text NOT NULL,
  seq integer NOT NULL CHECK(seq > 0),
  role text NOT NULL CHECK(role IN ('user','agent','system','tool')),
  kind text NOT NULL CHECK(kind IN ('goal','expectation','plan','tool','outcome','notice','failure')),
  body text NOT NULL,
  hash text NOT NULL CHECK(octet_length(hash) = 64),
  prev_hash text NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (actor,tenant,mission_id,seq),
  FOREIGN KEY (actor,tenant,mission_id)
    REFERENCES eternyx_agent_mission.missions(actor,tenant,mission_id) ON DELETE CASCADE
);

-- One charge. The key is the caller's, so the same work replayed charges the
-- mission once: the unique key is what makes the replay safe, not a check
-- that a second host might lose.
CREATE TABLE eternyx_agent_mission.charges (
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  charge_key text NOT NULL CHECK(octet_length(charge_key) BETWEEN 1 AND 128),
  tool text NOT NULL CHECK(octet_length(tool) BETWEEN 1 AND 128),
  micro bigint NOT NULL CHECK(micro >= 0),
  at_ms bigint NOT NULL,
  UNIQUE (actor,tenant,mission_id,charge_key),
  FOREIGN KEY (actor,tenant,mission_id)
    REFERENCES eternyx_agent_mission.missions(actor,tenant,mission_id) ON DELETE CASCADE
);

-- One audit entry, with its own chain. The idempotency key is what keeps a
-- replayed decision from being recorded twice.
CREATE TABLE eternyx_agent_mission.audit_entries (
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  seq integer NOT NULL CHECK(seq > 0),
  event text NOT NULL CHECK(octet_length(event) BETWEEN 1 AND 64),
  idem_key text NOT NULL CHECK(octet_length(idem_key) BETWEEN 1 AND 128),
  data text NOT NULL,
  hash text NOT NULL CHECK(octet_length(hash) = 64),
  prev_hash text NOT NULL,
  at_ms bigint NOT NULL,
  UNIQUE (actor,tenant,mission_id,seq),
  UNIQUE (actor,tenant,mission_id,idem_key),
    FOREIGN KEY (actor,tenant,mission_id)
      REFERENCES eternyx_agent_mission.missions(actor,tenant,mission_id) ON DELETE CASCADE
);

-- The objects exist now, so the objects can be revoked. A managed database
-- hands a new table to the API roles by default, and a table the API may read
-- is the whole leak this schema exists to prevent.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_mission FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_mission FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_mission FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_mission FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_mission FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_mission FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_mission FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_mission FROM PUBLIC;
