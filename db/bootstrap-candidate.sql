-- Review candidate, not a deployed Supabase migration.
-- Apply only to a verified, dedicated Agent development database.
BEGIN;
CREATE SCHEMA eternyx_agent_private;
REVOKE ALL ON SCHEMA eternyx_agent_private FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_private REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE eternyx_agent_private.missions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 objective text NOT NULL CHECK (octet_length(objective) BETWEEN 1 AND 8000 AND btrim(objective) <> ''),
 manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest)='object' AND octet_length(manifest::text)<=65536),
 review_hash text NOT NULL CHECK (review_hash ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'awaiting_review' CHECK (state IN ('awaiting_review','approved','executing','completed','failed','cancelled')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,id),
 UNIQUE(owner_id,id,review_hash)
);
CREATE TABLE eternyx_agent_private.memory (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('note','preference','knowledge','procedure','project')),
 title text NOT NULL CHECK(octet_length(title) BETWEEN 1 AND 160 AND btrim(title)<>''),
 body text NOT NULL CHECK(octet_length(body) BETWEEN 1 AND 4096 AND btrim(body)<>''),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now() CHECK(updated_at>=created_at)
);
CREATE TABLE eternyx_agent_private.approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL,
 mission_id uuid NOT NULL,
 review_hash text NOT NULL,
 issued_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '5 minutes'),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','consumed','revoked')),
 FOREIGN KEY(owner_id,mission_id,review_hash) REFERENCES eternyx_agent_private.missions(owner_id,id,review_hash) ON DELETE CASCADE,
 UNIQUE(owner_id,mission_id,id)
);
CREATE UNIQUE INDEX approvals_one_active ON eternyx_agent_private.approvals(mission_id) WHERE state='active';
CREATE TABLE eternyx_agent_private.receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL,
 mission_id uuid NOT NULL,
 approval_id uuid NOT NULL,
 task_id text NOT NULL CHECK(task_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 tool text NOT NULL CHECK(tool IN ('math.sum','text.stats')),
 input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
 output_hash text NOT NULL CHECK(output_hash ~ '^[0-9a-f]{64}$'),
 output jsonb NOT NULL CHECK(jsonb_typeof(output)='object' AND octet_length(output::text)<=8192),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(owner_id,mission_id,approval_id) REFERENCES eternyx_agent_private.approvals(owner_id,mission_id,id) ON DELETE CASCADE,
 UNIQUE(mission_id,task_id)
);
CREATE TABLE eternyx_agent_private.audit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL,
 mission_id uuid NOT NULL,
 event text NOT NULL CHECK(event IN ('reviewed','approved','revoked','claimed','completed','failed','cancelled')),
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(owner_id,mission_id) REFERENCES eternyx_agent_private.missions(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX missions_owner_time ON eternyx_agent_private.missions(owner_id,created_at DESC);
CREATE INDEX memory_owner_time ON eternyx_agent_private.memory(owner_id,updated_at DESC);
CREATE INDEX approvals_mission ON eternyx_agent_private.approvals(owner_id,mission_id);
CREATE INDEX receipts_approval ON eternyx_agent_private.receipts(owner_id,mission_id,approval_id);
CREATE INDEX audit_mission ON eternyx_agent_private.audit_events(owner_id,mission_id);
ALTER TABLE eternyx_agent_private.missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.missions FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.memory FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE eternyx_agent_private.audit_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_private FROM PUBLIC, anon, authenticated, service_role;
-- No policies, API grants, workers, credentials, extensions or exposed functions.
COMMIT;
