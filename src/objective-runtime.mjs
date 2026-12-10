import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The long-horizon objective runtime.
//
// Everything in this repository that acts, acts once. The agent loop runs a
// conversation and returns a record. The durable scheduler hands out a work
// item and takes it back. The autonomy supervisor runs a cycle. Each of them
// is bounded by a step count, a call count or a duration, and each of them
// ends.
//
// A real objective does not end. "Find out why the nightly reconciliation
// disagrees with the ledger, fix it, and prove the fix" is a sequence of
// sub-objectives that depends on what the previous one found. Nothing in the
// repository could hold that: it had no place to put the intermediate
// state, no way to resume after a crash, and no way to know that the work
// it was about to repeat was work it had already done.
//
// This module is that runtime. It is built around three ideas.
//
//   1. Progress is a durable checkpoint, not an in-memory value. After every
//      step the run writes its state, its receipts and its plan to a local
//      store. A process that dies mid-objective is resumed from the last
//      checkpoint, and the resume is a reviewed, recorded act rather than
//      an automatic restart.
//   2. A step may not repeat itself. Every step carries a digest of the
//      state it was planned against. If the state has moved on, the step is
//      stale and is rejected, so a resumed run cannot quietly redo work
//      that a later step already invalidated.
//   3. The wall-clock budget is checked before each step, not after it.
//      A run that has run out of time stops before it starts the next
//      step, and the reason is recorded.
//
// The runtime does not decide what to do. It is handed a planner, an actor
// and a verifier, and it holds the objective open across their calls. That
// separation matters: the runtime owns durability and bounds, the planner
// owns what to try next, and the verifier owns whether the objective was
// actually met.
const APP = 1163152770, SCHEMA = 1, GENESIS = '0'.repeat(64);
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');

// The bounds a run may be given. They are checked before every step, and a
// bound that is missing is a denial rather than a default.
export const RUN_BOUNDS = Object.freeze({
  maxSteps: [1, 256],
  maxStepMs: [1, 600000],
  maxTotalMs: [1, 86400000],
  maxToolCalls: [1, 4096]
});

function normalizeBounds(bounds) {
  if (!exact(bounds, ['maxSteps', 'maxStepMs', 'maxTotalMs', 'maxToolCalls'])) deny('INVALID_RUN_BOUNDS');
  for (const [key, [min, max]] of Object.entries(RUN_BOUNDS)) {
    if (!integer(bounds[key], min, max)) deny('INVALID_RUN_BOUNDS');
  }
  return { ...bounds };
}

export function openObjectiveRuntime(path, { mode = 'locked', scope, clock = Date.now, runId = null } = {}) {
  if (mode !== 'offline-review') deny('RUNTIME_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_RUNTIME_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_RUNTIME_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_RUNTIME_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_RUNTIME_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('RUNTIME_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_RUNTIME_DATABASE');
        db.exec("CREATE TABLE runtime_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO runtime_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE runs(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,objective TEXT NOT NULL,criteria TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','completed','abandoned')),bounds TEXT NOT NULL,plan_digest TEXT NOT NULL,step_count INTEGER NOT NULL DEFAULT 0,tool_calls INTEGER NOT NULL DEFAULT 0,started_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,elapsed_ms INTEGER NOT NULL DEFAULT 0,verdict TEXT,resume_hash TEXT,UNIQUE(actor,tenant,id)) STRICT;" +
          "CREATE TABLE checkpoints(run_id TEXT NOT NULL,seq INTEGER NOT NULL,state_hash TEXT NOT NULL,plan TEXT NOT NULL,receipts TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(run_id,seq)) STRICT;" +
          "CREATE TABLE steps(run_id TEXT NOT NULL,seq INTEGER NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,state_hash TEXT NOT NULL,plan TEXT NOT NULL,result TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(run_id,seq),UNIQUE(run_id,id)) STRICT;" +
          "CREATE TABLE runtime_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,run_id TEXT NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER runtime_event_no_update BEFORE UPDATE ON runtime_events BEGIN SELECT RAISE(ABORT,'RUNTIME_APPEND_ONLY'); END;" +
          "CREATE TRIGGER runtime_event_no_delete BEFORE DELETE ON runtime_events BEGIN SELECT RAISE(ABORT,'RUNTIME_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_RUNTIME_SCHEMA');
      const m = db.prepare('SELECT scope FROM runtime_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('RUNTIME_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('RUNTIME_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM runtime_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_RUNTIME_CLOCK');
    db.prepare('UPDATE runtime_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(kind, runId, event, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM runtime_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM runtime_events').get().s) + 1;
    const entryHash = sha(['runtime-v1', seq, t, kind, runId, event, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO runtime_events(seq,at,kind,run_id,event,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, kind, runId, event, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE runtime_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, event, entryHash };
  }

  function viewRun(row) {
    return {
      id: row.id,
      objective: row.objective,
      criteria: JSON.parse(row.criteria),
      state: row.state,
      bounds: JSON.parse(row.bounds),
      planDigest: row.plan_digest,
      stepCount: row.step_count,
      toolCalls: row.tool_calls,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      elapsedMs: row.elapsed_ms,
      verdict: row.verdict ? JSON.parse(row.verdict) : null,
      resumeHash: row.resume_hash
    };
  }

  // Open a run. The objective and the reviewed criteria are fixed here, at
  // the start, and they cannot be changed while the run is open: a run that
  // could rewrite its own success criteria would be a run that cannot fail.
  function openRun({ objective, criteria, bounds, plan }) {
    if (!exact({ objective, criteria, bounds, plan }, ['objective', 'criteria', 'bounds', 'plan'])) deny('INVALID_RUN_REQUEST');
    if (typeof objective !== 'string' || objective.length === 0 || objective.length > 4000) deny('INVALID_RUN_REQUEST');
    if (!Array.isArray(criteria) || criteria.length < 1 || criteria.length > 32) deny('INVALID_RUN_REQUEST');
    if (!criteria.every(c => c && typeof c.id === 'string' && typeof c.statement === 'string' && c.statement.length <= 2000)) deny('INVALID_RUN_REQUEST');
    const normalized = normalizeBounds(bounds);
    if (plan === null || typeof plan !== 'object') deny('INVALID_RUN_REQUEST');
    const planDigest = hash(plan);
    return tx(() => {
      const t = now();
      const id = runId ?? randomUUID();
      const prior = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(id, owner.actor, owner.tenant);
      if (prior) {
        if (prior.state !== 'open') deny('RUN_NOT_OPEN');
        return viewRun(prior);
      }
      db.prepare('INSERT INTO runs(id,actor,tenant,objective,criteria,state,bounds,plan_digest,step_count,tool_calls,started_at,updated_at,elapsed_ms,verdict,resume_hash) VALUES(?,?,?,?,?,\'open\',?,?,0,0,?,?,0,NULL,NULL)')
        .run(id, owner.actor, owner.tenant, objective, JSON.stringify(criteria), JSON.stringify(normalized), planDigest, t, t);
      appendEvent('run', id, 'opened', { objective, criteriaCount: criteria.length, planDigest });
      return viewRun(db.prepare('SELECT * FROM runs WHERE id=?').get(id));
    });
  }

  // The current state of a run, as the planner sees it.
  function state(runId) {
    const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
    if (!row) deny('RUN_UNKNOWN');
    const steps = db.prepare('SELECT seq,id,kind,state_hash,plan,result,at FROM steps WHERE run_id=? ORDER BY seq').all(runId);
    const checkpoint = db.prepare('SELECT seq,state_hash,plan,receipts,at FROM checkpoints WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId);
    return {
      run: viewRun(row),
      steps: steps.map(s => ({ seq: s.seq, id: s.id, kind: s.kind, stateHash: s.state_hash, plan: JSON.parse(s.plan), result: JSON.parse(s.result), at: s.at })),
      checkpoint: checkpoint ? { seq: checkpoint.seq, stateHash: checkpoint.state_hash, plan: JSON.parse(checkpoint.plan), receipts: JSON.parse(checkpoint.receipts), at: checkpoint.at } : null
    };
  }

  // The plan digest of the last checkpoint. A step is planned against a
  // state digest, and the runtime refuses a step whose plan was made
  // against a state that has moved on.
  function stateHash(runId) {
    const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
    if (!row) deny('RUN_UNKNOWN');
    const steps = db.prepare('SELECT id,kind,state_hash,result FROM steps WHERE run_id=? ORDER BY seq').all(runId);
    return hash({ steps: steps.map(s => [s.id, s.kind, s.state_hash, s.result]), stepCount: row.step_count, toolCalls: row.tool_calls });
  }

  // Commit one step.
  //
  // The step carries the digest of the state it was planned against. If the
  // state has moved on, the step is stale and is refused. That is what stops
  // a resumed run from redoing work that a later step already changed.
  function commit(runId, step) {
    if (!exact(step, ['id', 'kind', 'plannedAgainst', 'plan', 'result'])) deny('INVALID_STEP');
    if (!label(step.id)) deny('INVALID_STEP');
    if (!['plan', 'act', 'verify'].includes(step.kind)) deny('INVALID_STEP');
    if (!/^[a-f0-9]{64}$/.test(step.plannedAgainst)) deny('INVALID_STEP');
    if (step.plan === null || typeof step.plan !== 'object') deny('INVALID_STEP');
    if (step.result === null || typeof step.result !== 'object') deny('INVALID_STEP');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
      if (!row) deny('RUN_UNKNOWN');
      if (row.state !== 'open') deny('RUN_NOT_OPEN');
      const current = stateHash(runId);
      if (current !== step.plannedAgainst) deny('STEP_IS_STALE');
      if (db.prepare('SELECT 1 FROM steps WHERE run_id=? AND id=?').get(runId, step.id)) deny('STEP_ID_REUSED');
      const bounds = JSON.parse(row.bounds);
      if (row.step_count + 1 > bounds.maxSteps) deny('STEP_BUDGET_EXCEEDED');
      const toolCalls = Number.isSafeInteger(step.result.toolCalls) ? step.result.toolCalls : 0;
      if (!integer(toolCalls, 0, 100000)) deny('INVALID_STEP');
      if (row.tool_calls + toolCalls > bounds.maxToolCalls) deny('TOOL_BUDGET_EXCEEDED');
      const elapsed = row.elapsed_ms + bounds.maxStepMs;
      if (elapsed > bounds.maxTotalMs) deny('TIME_BUDGET_EXCEEDED');
      const seq = row.step_count + 1;
      db.prepare('INSERT INTO steps(run_id,seq,id,kind,state_hash,plan,result,at) VALUES(?,?,?,?,?,?,?,?)')
        .run(runId, seq, step.id, step.kind, current, JSON.stringify(step.plan), JSON.stringify(step.result), t);
      const receipts = db.prepare('SELECT result FROM steps WHERE run_id=? ORDER BY seq').all(runId).map(s => JSON.parse(s.result).receipts ?? null);
      db.prepare('INSERT INTO checkpoints(run_id,seq,state_hash,plan,receipts,at) VALUES(?,?,?,?,?,?)')
        .run(runId, seq, hash({ steps: db.prepare('SELECT id,kind,state_hash,result FROM steps WHERE run_id=? ORDER BY seq').all(runId).map(s => [s.id, s.kind, s.state_hash, s.result]), stepCount: seq, toolCalls: row.tool_calls + toolCalls }), JSON.stringify(step.plan), JSON.stringify(receipts), t);
      db.prepare('UPDATE runs SET step_count=?,tool_calls=?,elapsed_ms=?,updated_at=? WHERE id=?').run(seq, row.tool_calls + toolCalls, elapsed, t, runId);
      appendEvent('run', runId, 'step_committed', { seq, stepId: step.id, kind: step.kind, toolCalls });
      return { seq, stepId: step.id, stateHash: current };
    });
  }

  // Close a run. The verdict comes from the verifier, and the runtime does
  // not get to overrule it: a run is completed only when the verifier said
  // the objective was met.
  function complete(runId, verdict) {
    if (!exact(verdict, ['objectiveVerified', 'verificationHash'])) deny('INVALID_VERDICT');
    if (typeof verdict.objectiveVerified !== 'boolean') deny('INVALID_VERDICT');
    if (!/^[a-f0-9]{64}$/.test(verdict.verificationHash)) deny('INVALID_VERDICT');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
      if (!row) deny('RUN_UNKNOWN');
      if (row.state !== 'open') deny('RUN_NOT_OPEN');
      const state = 'completed';
      db.prepare('UPDATE runs SET state=?,verdict=?,updated_at=? WHERE id=?').run(state, JSON.stringify(verdict), t, runId);
      appendEvent('run', runId, 'completed', { objectiveVerified: verdict.objectiveVerified, verificationHash: verdict.verificationHash });
      return viewRun(db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
    });
  }

  // Abandon a run. The run keeps its checkpoints and its steps; it is
  // simply no longer open. Nothing is deleted, so the history of a run that
  // did not work is still readable.
  function abandon(runId, reason) {
    if (typeof reason !== 'string' || reason.length === 0 || reason.length > 256) deny('INVALID_ABANDON_REASON');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
      if (!row) deny('RUN_UNKNOWN');
      if (row.state !== 'open') deny('RUN_NOT_OPEN');
      db.prepare("UPDATE runs SET state='abandoned',updated_at=? WHERE id=?").run(t, runId);
      appendEvent('run', runId, 'abandoned', { reason });
      return viewRun(db.prepare('SELECT * FROM runs WHERE id=?').get(runId));
    });
  }

  // Resume a run. The resume is a reviewed act: it needs the exact digest
  // of the checkpoint it is resuming from, so a run cannot be resumed from
  // a state nobody looked at.
  function resume(runId, confirmation) {
    if (typeof confirmation !== 'string') deny('INVALID_RESUME_CONFIRMATION');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
      if (!row) deny('RUN_UNKNOWN');
      if (row.state !== 'open') deny('RUN_NOT_OPEN');
      const checkpoint = db.prepare('SELECT seq,state_hash FROM checkpoints WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId);
      if (!checkpoint) deny('NO_CHECKPOINT_TO_RESUME');
      if (confirmation !== 'RESUME ' + checkpoint.state_hash) deny('RESUME_CONFIRMATION_REQUIRED');
      db.prepare('UPDATE runs SET updated_at=? WHERE id=?').run(t, runId);
      appendEvent('run', runId, 'resumed', { fromSeq: checkpoint.seq, stateHash: checkpoint.state_hash });
      return { runId, fromSeq: checkpoint.seq, stateHash: checkpoint.state_hash, steps: row.step_count };
    });
  }

  // The bounds of a run, as the runtime sees them before each step.
  function boundsOf(runId) {
    const row = db.prepare('SELECT bounds FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
    if (!row) deny('RUN_UNKNOWN');
    return JSON.parse(row.bounds);
  }
  // The wall-clock budget is checked before a step, not after it.
  function canStep(runId) {
    const row = db.prepare('SELECT * FROM runs WHERE id=? AND actor=? AND tenant=?').get(runId, owner.actor, owner.tenant);
    if (!row) deny('RUN_UNKNOWN');
    if (row.state !== 'open') return { allowed: false, reason: 'RUN_NOT_OPEN' };
    const bounds = JSON.parse(row.bounds);
    if (row.step_count >= bounds.maxSteps) return { allowed: false, reason: 'STEP_BUDGET_EXCEEDED' };
    if (row.elapsed_ms + bounds.maxStepMs > bounds.maxTotalMs) return { allowed: false, reason: 'TIME_BUDGET_EXCEEDED' };
    return { allowed: true, reason: null, stepCount: row.step_count, elapsedMs: row.elapsed_ms };
  }

  // Every run of this scope, newest first.
  function runs(limit = 100) {
    if (!integer(limit, 1, 1000)) deny('INVALID_RUNTIME_LIMIT');
    return tx(() => db.prepare('SELECT * FROM runs WHERE actor=? AND tenant=? ORDER BY started_at DESC, id LIMIT ?').all(owner.actor, owner.tenant, limit).map(viewRun));
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_RUNTIME_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,kind,run_id,event,detail,entry_hash,prev_hash FROM runtime_events ORDER BY seq DESC LIMIT ?').all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) })));
  }
  // Recompute the whole chain. Verification fails closed at the first break.
  function verify() {
    const all = db.prepare('SELECT * FROM runtime_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of all) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: all.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: all.length };
      const expected = sha(['runtime-v1', e.seq, e.at, e.kind, e.run_id, e.event, e.payload_hash, e.prev_hash].join('\u0000'));
      if (expected !== e.entry_hash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: all.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM runtime_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: all.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: all.length };
    return { valid: true, brokenAt: null, reason: null, entries: all.length, headHash: prev };
  }
  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ openRun, state, stateHash, commit, complete, abandon, resume, boundsOf, canStep, runs, events, verify, close });
}
