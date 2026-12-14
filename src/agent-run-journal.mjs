import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The durable agent run journal.
//
// A reviewed policy bounds how much an unattended run may spend, but it does
// not remember what the run already did. Kill the process after three of five
// tool calls and the work is gone: the budget is spent and the receipts are
// lost with the heap. That is the difference between a bounded run and a
// resumable one.
//
// This module writes the agent loop's conversation down after every completed
// turn: the messages the model has seen, the receipts it has produced and the
// call identifiers already spent. A restarted loop with the same run id reads
// that checkpoint back and continues from the last finished turn instead of
// starting over. The model is never re-asked a question it already answered,
// and a completed tool call is never executed twice.
//
// What is durable here:
//
//   1. One checkpoint per run id, holding the loop's serializable state.
//   2. A hash of that checkpoint, so a torn or tampered row is refused on
//      load rather than resumed from.
//   3. A hash-chained, append-only event log of every checkpoint, clear and
//      terminal state, so the history of a run can be recomputed and checked.
//
// What it is not: it is not the budget. The call counter lives in the durable
// policy store and is spent before a call runs. This journal only records
// what happened so a resume does not repeat it. A crash mid-turn re-runs that
// one turn; the five local tools are deterministic and read-only, so that
// re-run is safe, and the durable call ceiling still bounds the total.
const APP = 1163152802, SCHEMA = 1, GENESIS = '0'.repeat(64), MAX_RUNS = 256;

const deny = code => { throw new Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');

const RUN_STATES = Object.freeze(['running', 'completed', 'failed', 'incomplete', 'cleared']);

export const AGENT_RUN_JOURNAL_SCHEMA = 'eternyx-agent-run-journal-v1';

export function openAgentRunJournal(path, { mode = 'locked', scope, clock = Date.now } = {}) {
  if (mode !== 'local-rehearsal') deny('RUN_JOURNAL_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_RUN_JOURNAL_CONFIG');
  if (!scope || typeof scope !== 'object' || Object.getPrototypeOf(scope) !== Object.prototype ||
      Object.keys(scope).length !== 2 || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_RUN_JOURNAL_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_RUN_JOURNAL_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_RUN_JOURNAL_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('RUN_JOURNAL_CLOSED'); };
  function tx(fn) {
    open();
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_RUN_JOURNAL_DATABASE');
        db.exec(
          "CREATE TABLE journal_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO journal_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          'CREATE TABLE runs(run_id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,objective TEXT NOT NULL,' +
          "state TEXT NOT NULL CHECK(state IN ('running','completed','failed','incomplete','cleared'))," +
          'updated_at INTEGER NOT NULL,steps INTEGER NOT NULL,checkpoint TEXT NOT NULL,checkpoint_hash TEXT NOT NULL) STRICT;' +
          'CREATE INDEX run_state ON runs(state,updated_at);' +
          'CREATE TABLE journal_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,run_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;' +
          "CREATE TRIGGER journal_event_no_update BEFORE UPDATE ON journal_events BEGIN SELECT RAISE(ABORT,'RUN_JOURNAL_APPEND_ONLY'); END;" +
          "CREATE TRIGGER journal_event_no_delete BEFORE DELETE ON journal_events BEGIN SELECT RAISE(ABORT,'RUN_JOURNAL_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';'
        );
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_RUN_JOURNAL_SCHEMA');
      const meta = db.prepare('SELECT scope FROM journal_meta WHERE id=1').get();
      if (!meta || meta.scope !== JSON.stringify(owner)) deny('RUN_JOURNAL_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('RUN_JOURNAL_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM journal_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_RUN_JOURNAL_CLOCK');
    db.prepare('UPDATE journal_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(runId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM journal_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM journal_events').get().s) + 1;
    const entryHash = sha(['agent-run-journal-v1', seq, t, runId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO journal_events(seq,at,run_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)')
      .run(seq, t, runId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE journal_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  // Persist the loop's state after one completed turn. The checkpoint is a
  // JSON blob the loop produced; the journal refuses anything that is not a
  // plain object so a caller cannot smuggle a live reference into the store.
  function save(runId, request) {
    if (!label(runId)) deny('INVALID_RUN_ID');
    if (!request || typeof request !== 'object' || Object.getPrototypeOf(request) !== Object.prototype) deny('INVALID_RUN_CHECKPOINT');
    const keys = Object.keys(request);
    if (keys.length !== 3 || !keys.includes('objective') || !keys.includes('checkpoint') || !keys.includes('state')) deny('INVALID_RUN_CHECKPOINT');
    const { objective, checkpoint, state } = request;
    if (typeof objective !== 'string' || !objective.trim() || objective.length > 2000 || !objective.isWellFormed()) deny('INVALID_RUN_OBJECTIVE');
    if (!RUN_STATES.includes(state)) deny('INVALID_RUN_STATE');
    if (!checkpoint || typeof checkpoint !== 'object' || Object.getPrototypeOf(checkpoint) !== Object.prototype) deny('INVALID_RUN_CHECKPOINT');
    let serialized;
    try { serialized = JSON.stringify(checkpoint); } catch { deny('INVALID_RUN_CHECKPOINT'); }
    if (typeof serialized !== 'string' || serialized.length > 4 * 1024 * 1024) deny('RUN_CHECKPOINT_TOO_LARGE');
    const checkpointHash = sha(serialized);
    const steps = Array.isArray(checkpoint.turns) ? checkpoint.turns.length : 0;
    return tx(() => {
      const t = now();
      const existing = db.prepare('SELECT run_id FROM runs WHERE run_id=?').get(runId);
      if (!existing && db.prepare('SELECT count(*) AS n FROM runs').get().n >= MAX_RUNS) deny('RUN_JOURNAL_CAPACITY');
      db.prepare('INSERT INTO runs(run_id,actor,tenant,objective,state,updated_at,steps,checkpoint,checkpoint_hash) VALUES(?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(run_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at,steps=excluded.steps,checkpoint=excluded.checkpoint,checkpoint_hash=excluded.checkpoint_hash')
        .run(runId, owner.actor, owner.tenant, objective, state, t, steps, serialized, checkpointHash);
      appendEvent(runId, state === 'running' ? 'checkpoint' : state, { steps, checkpointHash });
      return { runId, state, steps, checkpointHash, updatedAt: t };
    });
  }

  // Read a checkpoint back. The hash is verified before the JSON is parsed, so
  // a torn row is a refusal rather than a corrupt resume.
  function load(runId) {
    if (!label(runId)) deny('INVALID_RUN_ID');
    const row = db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
    if (!row) return null;
    if (sha(row.checkpoint) !== row.checkpoint_hash) deny('RUN_CHECKPOINT_INTEGRITY');
    let checkpoint;
    try { checkpoint = JSON.parse(row.checkpoint); } catch { deny('RUN_CHECKPOINT_INTEGRITY'); }
    return Object.freeze({ runId: row.run_id, objective: row.objective, state: row.state, steps: row.steps, updatedAt: row.updated_at, checkpoint });
  }

  // Forget a run so the next start is a fresh one. The event log keeps the
  // fact that it was cleared; only the resumable checkpoint is dropped.
  function clear(runId) {
    if (!label(runId)) deny('INVALID_RUN_ID');
    return tx(() => {
      const row = db.prepare('SELECT run_id FROM runs WHERE run_id=?').get(runId);
      if (!row) return { cleared: false };
      const t = now();
      db.prepare('DELETE FROM runs WHERE run_id=?').run(runId);
      appendEvent(runId, 'cleared', { at: t });
      return { cleared: true };
    });
  }

  function list() {
    return db.prepare('SELECT run_id,objective,state,updated_at,steps FROM runs ORDER BY updated_at DESC').all()
      .map(r => Object.freeze({ runId: r.run_id, objective: r.objective, state: r.state, updatedAt: r.updated_at, steps: r.steps }));
  }

  function status() {
    const rows = db.prepare('SELECT state,count(*) AS n FROM runs GROUP BY state').all();
    const counts = Object.fromEntries(rows.map(r => [r.state, r.n]));
    return Object.freeze({ runs: list().length, states: counts, headHash: db.prepare('SELECT head_hash FROM journal_meta WHERE id=1').get().head_hash });
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_RUN_JOURNAL_LIMIT');
    return db.prepare('SELECT seq,at,run_id,kind,detail,entry_hash,prev_hash FROM journal_events ORDER BY seq DESC LIMIT ?')
      .all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  function verify() {
    const rows = db.prepare('SELECT * FROM journal_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['agent-run-journal-v1', r.seq, r.at, r.run_id, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM journal_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  function close() { if (!closed) { db.close(); closed = true; } }

  return Object.freeze({ save, load, clear, list, status, events, verify, close, states: RUN_STATES });
}
