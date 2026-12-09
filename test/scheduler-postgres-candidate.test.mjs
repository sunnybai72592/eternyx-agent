import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const candidate=readFileSync(join(root,'db','scheduler-candidate.sql'),'utf8');
const acceptance=readFileSync(join(root,'db','scheduler-acceptance.sql'),'utf8');

test('the scheduler candidate is a review candidate and not a deployed migration',()=>{
 assert.match(candidate,/Review candidate, not a deployed Supabase migration/);
 assert.match(candidate,/Never apply to an existing Universe project/);
 assert.doesNotMatch(candidate,/CREATE POLICY/);
 assert.doesNotMatch(candidate,/GRANT\s+[^;]*\bTO\s+(anon|authenticated|service_role|PUBLIC)\b/i);
 assert.doesNotMatch(candidate,/GRANT\s+[^;]*\bTO\s+public\b/i);
});

test('the scheduler schema is default deny and unreachable through the API',()=>{
 assert.match(candidate,/CREATE SCHEMA eternyx_agent_scheduler;/);
 assert.match(candidate,/REVOKE ALL ON SCHEMA eternyx_agent_scheduler FROM PUBLIC, anon, authenticated, service_role;/);
 assert.match(candidate,/FORCE ROW LEVEL SECURITY/);
 assert.match(candidate,/REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_scheduler FROM PUBLIC, anon, authenticated, service_role;/);
 assert.match(candidate,/REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_scheduler FROM PUBLIC, anon, authenticated, service_role;/);
});

test('the fence, the retry policy and the dead-letter ledger live in the schema',()=>{
 assert.match(candidate,/fence bigint NOT NULL DEFAULT 0/);
 assert.match(candidate,/attempts integer NOT NULL DEFAULT 0/);
 assert.match(candidate,/CREATE VIEW eternyx_agent_scheduler\.dead_letters/);
 // A claim advances the fence, and a stale holder is refused.
 assert.match(candidate,/nf:=w\.fence\+1/);
 assert.match(candidate,/SCHEDULER_CLAIM_LOST/);
 // A work item waiting out its backoff is not claimable yet.
 assert.match(candidate,/WORK_ITEM_NOT_YET_DUE/);
 // A written-off work item is never run again.
 assert.match(candidate,/WORK_ITEM_DEAD_LETTERED/);
 // An interrupted claim is never retried automatically.
 assert.match(candidate,/AMBIGUOUS_INTERRUPTION/);
});

test('the event log is append-only and hash chained in the schema itself',()=>{
 assert.match(candidate,/CREATE TRIGGER scheduler_event_no_update BEFORE UPDATE/);
 assert.match(candidate,/CREATE TRIGGER scheduler_event_no_delete BEFORE DELETE/);
 assert.match(candidate,/SCHEDULER_APPEND_ONLY/);
 assert.match(candidate,/prev_hash text NOT NULL/);
 assert.match(candidate,/entry_hash text NOT NULL/);
 assert.match(candidate,/CREATE FUNCTION eternyx_agent_scheduler\.verify_chain/);
});

test('the acceptance script proves the fencing, retry and dead-letter semantics',()=>{
 assert.match(acceptance,/WORK_ITEM_ALREADY_LEASED/);
 assert.match(acceptance,/SCHEDULER_CLAIM_LOST/);
 assert.match(acceptance,/WORK_ITEM_NOT_YET_DUE/);
 assert.match(acceptance,/WORK_ITEM_DEAD_LETTERED/);
 assert.match(acceptance,/SCHEDULER_APPEND_ONLY/);
 assert.match(acceptance,/verify_chain/);
 // The acceptance runs inside a transaction that is rolled back, so a
 // disposable database keeps nothing from it.
 assert.match(acceptance,/BEGIN;[\s\S]*ROLLBACK;/);
});
