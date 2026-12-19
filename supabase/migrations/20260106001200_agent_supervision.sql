-- Hosted migration for the dedicated Eternyx Agent project only.
-- Generated from db/hosted-supervision-candidate.sql by scripts/build-hosted-migration.mjs. Do not edit by hand.
-- Not applied. The schema stays unexposed and ungranted until the activation review.
-- The Supabase CLI applies this file inside a single transaction.
--
-- The supervision plane: who is doing a piece of work, what happened to the
-- attempt, and what the supervisor decided next.
--
-- The execution plane keeps the *state* of a mission. The mission plane keeps
-- the thread. This schema keeps the third thing that neither of them can
-- answer: when the worker that was doing the work stops answering, somebody
-- has to notice, decide whether the work may be done again, and record that
-- decision. A supervisor that only watches a worker that is alive is not a
-- supervisor.
--
-- Three records:
--
--   * a **work item** — the work to be done, where it is in its life
--     (`pending`, `running`, `retry_wait`, `succeeded`, `failed`,
--     `reconciliation`), how many attempts it has had, the **fence** of the
--     attempt that owns it now, when that attempt's lease runs out, and when
--     the item may be attempted again. The fence is monotonic, so a worker
--     that was displaced cannot come back and finish the item with an old
--     token: it is locked out rather than merely slow;
--
--   * an **attempt** — one row per try, with the phase it reached
--     (`claimed`, `effect_started`, `effect_done`) and how it ended
--     (`succeeded`, `failed`, `interrupted`). The phase is what separates a
--     crash that is *unambiguous* from one that is not: an attempt that never
--     left `claimed` cannot have performed its effect, so the work may be
--     attempted again, and an attempt that reached `effect_started` may have
--     performed it, so it may not;
--
--   * a **supervisor event** — the append-only history of what the supervisor
--     was asked to do and what it decided: enqueued, claimed, effect started,
--     effect done, died, taken over, reconciled, failed, completed.
--
-- The rows are bound to an **account** as well as to an actor and a tenant.
-- The account is the person the work belongs to; another account in the same
-- tenant cannot see it, even though it shares the tenant. The account id
-- comes from the session, not from the caller.
--
-- The tables are private to the Agent: no API role holds usage on the schema
-- and no API role holds a privilege on a table in it. The revokes of the
-- *objects* are at the end of this file, after the objects exist — a revoke
-- on a table that does not exist yet is a revoke on nothing.
--
-- What this does not close: this schema records the supervisor's decisions;
-- it does not make them. It cannot see that a worker died — that evidence is
-- the supervisor's own observation of the process, and the database only
-- learns it when the supervisor says so. It cannot prove that an effect
-- happened; an item in `reconciliation` says that nobody knows, and only a
-- read-back of the effect itself can change that. It does not run a worker,
-- schedule one, or hold a lease alive: the lease here is a timestamp, not a
-- lock, and a host that stops renewing it has simply lost it. It says
-- nothing about whether the work was any good.
CREATE SCHEMA eternyx_agent_supervision;
REVOKE ALL ON SCHEMA eternyx_agent_supervision FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON ROUTINES FROM PUBLIC;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA eternyx_agent_supervision FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON FUNCTIONS FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_supervision REVOKE ALL ON ROUTINES FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- The work to be done, and where it is in its life.
CREATE TABLE eternyx_agent_supervision.work_items (
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  work_item_id text NOT NULL CHECK(octet_length(work_item_id) BETWEEN 1 AND 64),
  kind text NOT NULL CHECK(octet_length(kind) BETWEEN 1 AND 64),
  effect_key text CHECK(effect_key IS NULL OR octet_length(effect_key) BETWEEN 1 AND 128),
  effect_mode text CHECK(effect_mode IS NULL OR effect_mode IN ('keyed','unkeyed')),
  state text NOT NULL CHECK(state IN ('pending','running','retry_wait','succeeded','failed','reconciliation')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 16),
  fence_token bigint NOT NULL DEFAULT 0 CHECK(fence_token >= 0),
  worker text CHECK(worker IS NULL OR octet_length(worker) BETWEEN 1 AND 64),
  lease_expires_at_ms bigint,
  next_attempt_at_ms bigint NOT NULL,
  last_error text CHECK(last_error IS NULL OR octet_length(last_error) BETWEEN 1 AND 128),
  receipt jsonb,
  created_at_ms bigint NOT NULL,
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (actor, tenant, account_id, work_item_id)
);

-- One row per try. The phase is what tells a crash from an interruption.
CREATE TABLE eternyx_agent_supervision.attempts (
  id bigserial PRIMARY KEY,
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  work_item_id text NOT NULL CHECK(octet_length(work_item_id) BETWEEN 1 AND 64),
  attempt_no integer NOT NULL CHECK(attempt_no > 0),
  worker text NOT NULL CHECK(octet_length(worker) BETWEEN 1 AND 64),
  fence_token bigint NOT NULL CHECK(fence_token > 0),
  phase text NOT NULL CHECK(phase IN ('claimed','effect_started','effect_done')),
  outcome text CHECK(outcome IS NULL OR outcome IN ('succeeded','failed','interrupted')),
  error_code text CHECK(error_code IS NULL OR octet_length(error_code) BETWEEN 1 AND 128),
  started_at_ms bigint NOT NULL,
  ended_at_ms bigint,
  UNIQUE (actor, tenant, account_id, work_item_id, attempt_no)
);

-- The append-only history of what the supervisor was asked to do.
CREATE TABLE eternyx_agent_supervision.supervisor_events (
  id bigserial PRIMARY KEY,
  actor text NOT NULL CHECK(octet_length(actor) BETWEEN 1 AND 64),
  tenant text NOT NULL CHECK(octet_length(tenant) BETWEEN 1 AND 64),
  account_id text NOT NULL CHECK(octet_length(account_id) BETWEEN 1 AND 64),
  work_item_id text NOT NULL CHECK(octet_length(work_item_id) BETWEEN 1 AND 64),
  event text NOT NULL CHECK(octet_length(event) BETWEEN 1 AND 64),
  worker text CHECK(worker IS NULL OR octet_length(worker) BETWEEN 1 AND 64),
  fence_token bigint CHECK(fence_token IS NULL OR fence_token >= 0),
  detail jsonb,
  at_ms bigint NOT NULL
);

-- The objects exist now, so the objects can be revoked.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_supervision FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_supervision FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_supervision FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_supervision FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_supervision FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_supervision FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_supervision FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_supervision FROM PUBLIC;
