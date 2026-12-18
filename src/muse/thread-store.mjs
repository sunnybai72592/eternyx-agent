import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The thread is the unit a user sees and a run is recorded against.
//
// Muse-class products are conversational: a user states a goal in a thread,
// watches it become a plan, and sees each step and its evidence appended to the
// same thread. That requires a durable, ordered, tamper-evident history, not a
// log file. This store is the conversation's source of truth.
//
// Guarantees:
//   * Scope-bound. Every read and write names an actor and a tenant; a turn
//     written in one scope is invisible in another.
//   * Ordered. Turns are appended with a contiguous sequence number per thread.
//   * Hash-chained. Each turn commits to its predecessor, and `verify()`
//     recomputes the chain from the stored bodies, so an edited row is visible.
//   * Plain, local, no network. This is not a hosted database.
//
// The body is stored as canonical JSON. Only plain JSON values are accepted, so
// a caller cannot smuggle a function, a buffer or a class instance into history.

const APP = 1163152777;
const SCHEMA = 1;
const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);
const sha = v => createHash('sha256').update(v).digest('hex');
const GENESIS = 'GENESIS';

export const THREAD_STATUS = Object.freeze(['open', 'running', 'waiting', 'done', 'failed']);
export const TURN_ROLES = Object.freeze(['user', 'agent', 'system', 'tool']);
export const TURN_KINDS = Object.freeze(['goal', 'expectation', 'plan', 'tool', 'outcome', 'notice', 'failure']);

function canon(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) deny('INVALID_TURN_BODY');
    return v;
  }
  if (Array.isArray(v)) return v.map(canon);
  if (record(v)) {
    const out = {};
    for (const key of Object.keys(v).sort()) out[key] = canon(v[key]);
    return out;
  }
  deny('INVALID_TURN_BODY');
}

function turnHash(prevHash, { role, kind, at, seq, body }) {
  return sha(prevHash + '\n' + role + '\n' + kind + '\n' + at + '\n' + seq + '\n' + body);
}

function mapThread(row) {
  return Object.freeze({
    threadId: row.thread_id,
    actor: row.actor,
    tenant: row.tenant,
    title: row.title,
    objective: row.objective,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

// The canonical form of a turn body and the hash that chains one turn to the
// next. They are exported so that a store which keeps the same history in
// another database — the hosted one — produces the same chain and can be
// verified by the same rule.
export function canonicalTurnBody(v) { return canon(v); }
export function turnChainHash(prevHash, { role, kind, at, seq, body }) {
  return turnHash(prevHash, { role, kind, at, seq, body });
}

export function openThreadStore(path, { clock = Date.now } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || typeof clock !== 'function') deny('INVALID_THREAD_STORE_CONFIG');
  try { if (!lstatSync(path).isFile()) deny('INVALID_THREAD_STORE_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('THREAD_STORE_CLOSED'); };
  function tx(fn) {
    open();
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_THREAD_STORE_DATABASE');
        db.exec(`CREATE TABLE muse_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL) STRICT;
INSERT INTO muse_clock VALUES(1,0);
CREATE TABLE muse_threads (
  thread_id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  tenant TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','running','waiting','done','failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(actor,tenant,thread_id)
) STRICT;
CREATE INDEX muse_threads_scope ON muse_threads(tenant,actor,updated_at);
CREATE TABLE muse_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  tenant TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user','agent','system','tool')),
  kind TEXT NOT NULL CHECK(kind IN ('goal','expectation','plan','tool','outcome','notice','failure')),
  body TEXT NOT NULL,
  hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE(thread_id,seq)
) STRICT;
CREATE INDEX muse_turns_scope ON muse_turns(tenant,actor,thread_id,seq);
PRAGMA application_id=1163152777;
PRAGMA user_version=1;`);
      } else if (app !== APP || version !== SCHEMA) {
        deny('UNSUPPORTED_THREAD_STORE_SCHEMA');
      }
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('THREAD_STORE_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM muse_clock WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_CLOCK');
    db.prepare('UPDATE muse_clock SET last_ms=? WHERE id=?').run(t, 1);
    return t;
  }
  function row(scope, threadId) {
    return db.prepare('SELECT * FROM muse_threads WHERE actor=? AND tenant=? AND thread_id=?').get(scope.actor, scope.tenant, threadId);
  }

  // Open a thread. Re-opening the same id in the same scope returns the
  // existing thread unchanged, so a retried intake cannot fork the history.
  function openThread(scope, input) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!exact(input, ['threadId', 'title', 'objective'])) deny('INVALID_THREAD');
    if (!label(input.threadId) || typeof input.title !== 'string' || input.title.trim().length === 0 || input.title.length > 200) deny('INVALID_THREAD');
    if (typeof input.objective !== 'string' || input.objective.trim().length === 0 || input.objective.length > 2000 || !input.objective.isWellFormed()) deny('INVALID_THREAD');
    return tx(() => {
      const prior = row(scope, input.threadId);
      if (prior) return mapThread(prior);
      const t = now();
      db.prepare('INSERT INTO muse_threads(thread_id,actor,tenant,title,objective,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(input.threadId, scope.actor, scope.tenant, input.title.trim(), input.objective.trim(), 'open', t, t);
      return mapThread(row(scope, input.threadId));
    });
  }

  function thread(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    const r = row(scope, threadId);
    return r ? mapThread(r) : null;
  }

  function threads(scope) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    return db.prepare('SELECT * FROM muse_threads WHERE actor=? AND tenant=? ORDER BY updated_at DESC, thread_id').all(scope.actor, scope.tenant).map(mapThread);
  }

  // Compare-and-set a status. Claiming a waiting thread is a single atomic
  // transition, so two resumes that race cannot both win.
  function transition(scope, threadId, from, to) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId) || !THREAD_STATUS.includes(from) || !THREAD_STATUS.includes(to)) deny('INVALID_THREAD_STATUS');
    return tx(() => {
      const r = row(scope, threadId);
      if (!r) deny('THREAD_NOT_FOUND');
      if (r.status !== from) deny('THREAD_STATE_CONFLICT');
      const t = now();
      db.prepare('UPDATE muse_threads SET status=?,updated_at=? WHERE actor=? AND tenant=? AND thread_id=?').run(to, t, scope.actor, scope.tenant, threadId);
      return mapThread(row(scope, threadId));
    });
  }

  function setStatus(scope, threadId, status) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId) || !THREAD_STATUS.includes(status)) deny('INVALID_THREAD_STATUS');
    return tx(() => {
      const r = row(scope, threadId);
      if (!r) deny('THREAD_NOT_FOUND');
      const t = now();
      db.prepare('UPDATE muse_threads SET status=?,updated_at=? WHERE actor=? AND tenant=? AND thread_id=?').run(status, t, scope.actor, scope.tenant, threadId);
      return mapThread(row(scope, threadId));
    });
  }

  function appendTurn(scope, threadId, turn) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId) || !exact(turn, ['role', 'kind', 'body'])) deny('INVALID_TURN');
    if (!TURN_ROLES.includes(turn.role) || !TURN_KINDS.includes(turn.kind) || !record(turn.body)) deny('INVALID_TURN');
    const bodyText = JSON.stringify(canon(turn.body));
    if (Buffer.byteLength(bodyText, 'utf8') > 65536) deny('INVALID_TURN_BODY');
    return tx(() => {
      const r = row(scope, threadId);
      if (!r) deny('THREAD_NOT_FOUND');
      const last = db.prepare('SELECT seq,hash FROM muse_turns WHERE actor=? AND tenant=? AND thread_id=? ORDER BY seq DESC LIMIT 1').get(scope.actor, scope.tenant, threadId);
      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.hash : GENESIS;
      const at = now();
      const hash = turnHash(prevHash, { role: turn.role, kind: turn.kind, at, seq, body: bodyText });
      db.prepare('INSERT INTO muse_turns(thread_id,actor,tenant,seq,role,kind,body,hash,prev_hash,at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(threadId, scope.actor, scope.tenant, seq, turn.role, turn.kind, bodyText, hash, prevHash, at);
      db.prepare('UPDATE muse_threads SET updated_at=? WHERE actor=? AND tenant=? AND thread_id=?').run(at, scope.actor, scope.tenant, threadId);
      return Object.freeze({ seq, role: turn.role, kind: turn.kind, body: canon(turn.body), hash, prevHash, at });
    });
  }

  function turns(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (!row(scope, threadId)) deny('THREAD_NOT_FOUND');
    return db.prepare('SELECT * FROM muse_turns WHERE actor=? AND tenant=? AND thread_id=? ORDER BY seq').all(scope.actor, scope.tenant, threadId)
      .map(r => Object.freeze({ seq: r.seq, role: r.role, kind: r.kind, body: JSON.parse(r.body), hash: r.hash, prevHash: r.prev_hash, at: r.at }));
  }

  // Recompute the whole chain from the stored bodies. This is what makes the
  // history evidence instead of a transcript the store merely asserts.
  function verify(scope, threadId) {
    if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
    if (!label(threadId)) deny('INVALID_THREAD_ID');
    if (!row(scope, threadId)) deny('THREAD_NOT_FOUND');
    const rows = db.prepare('SELECT * FROM muse_turns WHERE actor=? AND tenant=? AND thread_id=? ORDER BY seq').all(scope.actor, scope.tenant, threadId);
    let prevHash = GENESIS;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.seq !== i + 1) return Object.freeze({ ok: false, turns: rows.length, reason: 'SEQ_GAP' });
      if (r.prev_hash !== prevHash) return Object.freeze({ ok: false, turns: rows.length, reason: 'BROKEN_LINK' });
      const expected = turnHash(prevHash, { role: r.role, kind: r.kind, at: r.at, seq: r.seq, body: r.body });
      if (expected !== r.hash) return Object.freeze({ ok: false, turns: rows.length, reason: 'HASH_MISMATCH' });
      prevHash = r.hash;
    }
    return Object.freeze({ ok: true, turns: rows.length, head: prevHash });
  }

  function close() { if (closed) return; db.close(); closed = true; }
  return Object.freeze({ openThread, thread, threads, transition, setStatus, appendTurn, turns, verify, close });
}
