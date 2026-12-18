-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/execution-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The execution plane: what a mission is *doing*, and what it has already
-- done, in a place two hosts can both reach.
--
-- The mission plane (`db/mission-candidate.sql`) keeps the thread, the
-- charges and the audit entries. It does not keep the state a mission is in:
-- whether it is waiting for an approval, whether an approval was granted,
-- whether the controlled action has already been performed, and whether a
-- worker owns the right to finish it. Without that, a host that dies
-- mid-mission leaves the mission in a state nobody can name, and the second
-- host has to guess whether the work was done.
--
-- This candidate keeps that state:
--
--   * an execution is one row: the account that owns it, the plan it was
--     given, the hash of that plan, and the state it is in;
--   * an approval is one row: who claimed it, and whether it was decided;
--   * a claim is one row with a fence: the worker that owns the mission, the
--     fence token that proves it is the current owner, and when the claim
--     goes stale. A second worker that finds a live claim is refused; a
--     second worker that finds a stale one takes the mission with a *higher*
--     fence, and the old owner is fenced out by that number;
--   * an effect intent is written *before* the effect happens, so a host that
--     dies between the intent and the receipt leaves a record that says
--     "this may have happened";
--   * a receipt is stored under a key, so the same receipt is stored once.
--
-- The effect itself is *not* a row here. The effect is something outside the
-- database — a file, a message, a purchase — and the receipt is the record
-- of it. The plane keeps the intent and the receipt; whether the effect
-- happened is answered by reading the effect back, not by reading a row.
--
-- The tables are private to the Agent: no API role holds usage on the schema
-- and no API role holds a privilege on a table in it. The revokes of the
-- *objects* are at the end of this file, after the objects exist — a revoke
-- on a table that does not exist yet is a revoke on nothing.
--
-- What this does not close: this is a place to keep the state, not a
-- scheduler and not a supervisor. Nothing here starts a mission, recovers a
-- dead one on its own, or notices that a worker died; a drill has to do
-- those things. It does not make the external effect idempotent: an effect
-- that cannot be read back cannot be made exactly-once from here, and the
-- honest answer in that case is a reconciliation state rather than a repeat.
-- It does not replace the mission plane: the charges and the audit entries of
-- a mission still live there, and the two are joined by the mission id.
CREATE SCHEMA eternyx_agent_execution;
REVOKE ALL ON SCHEMA eternyx_agent_execution FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_execution FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_execution REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- One execution. The account is on the row, so an operation for one account
-- cannot be performed by another. The plan and its hash are on the row, so a
-- recovered worker can prove the plan it is finishing is the plan it was
-- given.
CREATE TABLE eternyx_agent_execution.executions (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  mission_id text NOT NULL CHECK(octet_length(mission_id) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  plan_hash text NOT NULL CHECK(octet_length(plan_hash) = 64),
  plan jsonb NOT NULL,
  state text NOT NULL CHECK(state IN ('pending_approval','approved','executing','completed','cancelled','reconciliation_required')),
  approval_id text,
  effect_key text,
  effect_mode text CHECK(effect_mode IS NULL OR effect_mode IN ('keyed','unkeyed')),
  effect_intent_at_ms bigint,
  effect_receipt jsonb,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, mission_id)
);

-- One approval. The claim of an approval is recorded separately from its
-- decision, because a worker that claimed an approval and died before
-- deciding it has not decided anything.
CREATE TABLE eternyx_agent_execution.approvals (
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  approval_id text NOT NULL CHECK(octet_length(approval_id) BETWEEN 1 AND 128),
  claimed_by text,
  claimed_at_ms bigint,
  decision text CHECK(decision IS NULL OR decision IN ('granted')),
  decided_at_ms bigint,
  PRIMARY KEY (actor, tenant, mission_id, approval_id),
  FOREIGN KEY (actor, tenant, mission_id)
    REFERENCES eternyx_agent_execution.executions(actor, tenant, mission_id) ON DELETE CASCADE
);

-- One claim, with its fence. The fence rises every time the claim changes
-- hands, and every write that depends on ownership carries the fence it was
-- taken under, so a worker that was superseded cannot write.
CREATE TABLE eternyx_agent_execution.claims (
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  fence bigint NOT NULL CHECK(fence > 0),
  owner text NOT NULL CHECK(octet_length(owner) BETWEEN 1 AND 64),
  claimed_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL,
  released_at_ms bigint,
  PRIMARY KEY (actor, tenant, mission_id),
  FOREIGN KEY (actor, tenant, mission_id)
    REFERENCES eternyx_agent_execution.executions(actor, tenant, mission_id) ON DELETE CASCADE
);

-- One receipt, stored under a key. The key is what makes the same receipt
-- stored once.
CREATE TABLE eternyx_agent_execution.actions (
  actor text NOT NULL,
  tenant text NOT NULL,
  mission_id text NOT NULL,
  action_key text NOT NULL CHECK(octet_length(action_key) BETWEEN 1 AND 128),
  receipt jsonb NOT NULL,
  at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, mission_id, action_key),
  FOREIGN KEY (actor, tenant, mission_id)
    REFERENCES eternyx_agent_execution.executions(actor, tenant, mission_id) ON DELETE CASCADE
);

-- The objects exist now, so the objects can be revoked.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_execution FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_execution FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_execution FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_execution FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_execution FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_execution FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_execution FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_execution FROM PUBLIC;
