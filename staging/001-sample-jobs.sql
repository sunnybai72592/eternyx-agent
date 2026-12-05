CREATE TABLE IF NOT EXISTS agent_stage_jobs (
 id TEXT PRIMARY KEY NOT NULL,
 owner TEXT NOT NULL CHECK(length(owner)=64),
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL CHECK(expires_at=created_at+300000),
 review_hash TEXT NOT NULL UNIQUE CHECK(length(review_hash)=64),
 state TEXT NOT NULL CHECK(state IN ('awaiting_review','approved','running','completed','cancelled','expired','interrupted')),
 claimed_at INTEGER,
 result TEXT,
 CHECK((state IN ('running','completed','interrupted'))=(claimed_at IS NOT NULL)),
 CHECK((state='completed')=(result IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS agent_stage_owner ON agent_stage_jobs(owner,created_at DESC,id);
CREATE INDEX IF NOT EXISTS agent_stage_ready ON agent_stage_jobs(state,created_at,id,expires_at);
