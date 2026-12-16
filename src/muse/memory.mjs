import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// Personalization for the Muse-class loop: a scoped profile and episodic recall.
//
// Muse-class agents are expected to remember the person they work for. Two
// different memories do that job and they are not the same kind of record:
//
//   profile    current facts about the user ("timezone = Asia/Kolkata").
//              A profile is mutable by nature: a fact can change, so it is
//              stored as a current value with its source and update time.
//
//   episodes   what a past run actually did. Each episode is append-only and
//              hash-chained, like the thread it summarises, so recall is a
//              claim about a record rather than a paraphrase.
//
// Both are scope-bound to one actor in one tenant. Neither is a place to store
// a capability, a credential or an authority: the planner receives memory as
// context only, and the plan it returns is still validated against the closed
// schema before anything runs. Remembered content cannot define a tool or
// widen a scope.
//
// Recall is deterministic and lexical. There is no embedding model and no
// provider call. A future slice can add a semantic projection, but the ranking
// here is a stable function of the text, so the same profile and episodes
// always produce the same context.

const APP = 1163152778;
const SCHEMA = 1;
const MAX_PROFILE = 64;
const MAX_EPISODES = 512;
const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const capability = v => typeof v === 'string' && /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){1,4}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);
const sha = v => createHash('sha256').update(v).digest('hex');
const GENESIS = 'GENESIS';
const PROFILE_KEY = /^[a-z][a-z0-9_.-]{0,63}$/;

function plainText(v, max) {
  return typeof v === 'string' && v.length <= max && v.isWellFormed() && !v.includes('\0');
}
function nonEmptyText(v, max) {
  return plainText(v, max) && v.trim().length > 0;
}

function canon(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) deny('INVALID_MEMORY_BODY');
    return v;
  }
  if (Array.isArray(v)) return v.map(canon);
  if (record(v)) {
    const out = {};
    for (const key of Object.keys(v).sort()) out[key] = canon(v[key]);
    return out;
  }
  deny('INVALID_MEMORY_BODY');
}

const STOP = new Set('a an and are as at be by for from in is it of on or that the this to was were with we i our you your they their he she them us but not no if then than so such can could will would shall should may might must do does did done have has had having about into over under again once here there when where why how all any both each few more most other some only own same too very just run goal thing'.split(' '));

function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  return word;
}
function stems(text) {
  const raw = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set();
  for (const word of raw) {
    if (word.length < 2 || STOP.has(word)) continue;
    out.add(stem(word));
  }
  return out;
}

function episodeHash(prevHash, { seq, episodeId, at, body }) {
  return sha(prevHash + '\n' + seq + '\n' + episodeId + '\n' + at + '\n' + body);
}

export function openMuseMemory(path, { clock = Date.now } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || typeof clock !== 'function') deny('INVALID_MEMORY_CONFIG');
  try { if (!lstatSync(path).isFile()) deny('INVALID_MEMORY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('MEMORY_CLOSED'); };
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
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_MEMORY_DATABASE');
        db.exec(`CREATE TABLE muse_memory_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL) STRICT;
INSERT INTO muse_memory_clock VALUES(1,0);
CREATE TABLE muse_profiles (
  actor TEXT NOT NULL,
  tenant TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(actor,tenant,key)
) STRICT;
CREATE TABLE muse_episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  tenant TEXT NOT NULL,
  seq INTEGER NOT NULL,
  episode_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('done','failed')),
  tools TEXT NOT NULL,
  digest TEXT NOT NULL,
  body TEXT NOT NULL,
  hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE(actor,tenant,seq),
  UNIQUE(actor,tenant,episode_id)
) STRICT;
CREATE INDEX muse_episodes_scope ON muse_episodes(tenant,actor,at);
PRAGMA application_id=1163152778;
PRAGMA user_version=1;`);
      } else if (app !== APP || version !== SCHEMA) {
        deny('UNSUPPORTED_MEMORY_SCHEMA');
      }
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('MEMORY_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM muse_memory_clock WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_CLOCK');
    db.prepare('UPDATE muse_memory_clock SET last_ms=? WHERE id=?').run(t, 1);
    return t;
  }
  function count(table, scope) {
    return db.prepare(`SELECT count(*) AS n FROM ${table} WHERE actor=? AND tenant=?`).get(scope.actor, scope.tenant).n;
  }

  // A profile fact is a current value, not history. Upserting the same key
  // replaces the value and records who said it and when.
  function setProfile(scope, input) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    if (!exact(input, ['key', 'value', 'source'])) deny('INVALID_PROFILE_FACT');
    if (typeof input.key !== 'string' || !PROFILE_KEY.test(input.key)) deny('INVALID_PROFILE_FACT');
    if (!plainText(input.value, 2000) || !label(input.source)) deny('INVALID_PROFILE_FACT');
    return tx(() => {
      const exists = db.prepare('SELECT 1 FROM muse_profiles WHERE actor=? AND tenant=? AND key=?').get(scope.actor, scope.tenant, input.key);
      if (!exists && count('muse_profiles', scope) >= MAX_PROFILE) deny('PROFILE_LIMIT_REACHED');
      const at = now();
      db.prepare(`INSERT INTO muse_profiles(actor,tenant,key,value,source,updated_at) VALUES(?,?,?,?,?,?)
ON CONFLICT(actor,tenant,key) DO UPDATE SET value=excluded.value,source=excluded.source,updated_at=excluded.updated_at`)
        .run(scope.actor, scope.tenant, input.key, input.value, input.source, at);
      return Object.freeze({ key: input.key, value: input.value, source: input.source, updatedAt: at });
    });
  }

  function profile(scope) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    return db.prepare('SELECT key,value,source,updated_at FROM muse_profiles WHERE actor=? AND tenant=? ORDER BY key').all(scope.actor, scope.tenant)
      .map(row => Object.freeze({ key: row.key, value: row.value, source: row.source, updatedAt: row.updated_at }));
  }

  // Append one episode summary. The body is canonical and the row commits to
  // its predecessor, so `verify()` can recompute the chain from stored bodies.
  function recordEpisode(scope, input) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    if (!exact(input, ['threadId', 'objective', 'outcome', 'status', 'tools', 'digest'])) deny('INVALID_EPISODE');
    if (!label(input.threadId) || !nonEmptyText(input.objective, 2000) || !nonEmptyText(input.outcome, 2000)) deny('INVALID_EPISODE');
    if (input.status !== 'done' && input.status !== 'failed') deny('INVALID_EPISODE');
    if (!Array.isArray(input.tools) || input.tools.length > 16 || !input.tools.every(capability)) deny('INVALID_EPISODE');
    if (typeof input.digest !== 'string' || !/^[0-9a-f]{0,64}$/.test(input.digest)) deny('INVALID_EPISODE');
    const body = JSON.stringify(canon({
      threadId: input.threadId,
      objective: input.objective,
      outcome: input.outcome,
      status: input.status,
      tools: input.tools,
      digest: input.digest
    }));
    if (Buffer.byteLength(body, 'utf8') > 65536) deny('INVALID_EPISODE');
    return tx(() => {
      if (count('muse_episodes', scope) >= MAX_EPISODES) deny('EPISODE_LIMIT_REACHED');
      const last = db.prepare('SELECT seq,hash FROM muse_episodes WHERE actor=? AND tenant=? ORDER BY seq DESC LIMIT 1').get(scope.actor, scope.tenant);
      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.hash : GENESIS;
      const at = now();
      const episodeId = randomUUID();
      const hash = episodeHash(prevHash, { seq, episodeId, at, body });
      db.prepare('INSERT INTO muse_episodes(actor,tenant,seq,episode_id,thread_id,objective,outcome,status,tools,digest,body,hash,prev_hash,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(scope.actor, scope.tenant, seq, episodeId, input.threadId, input.objective, input.outcome, input.status, JSON.stringify(input.tools), input.digest, body, hash, prevHash, at);
      return Object.freeze({ episodeId, seq, at, hash });
    });
  }

  function episodes(scope, { limit = 32 } = {}) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    if (!integer(limit, 1, 256)) deny('INVALID_MEMORY_QUERY');
    return db.prepare('SELECT * FROM muse_episodes WHERE actor=? AND tenant=? ORDER BY seq DESC LIMIT ?').all(scope.actor, scope.tenant, limit)
      .map(row => {
        const body = JSON.parse(row.body);
        return Object.freeze({ ...body, episodeId: row.episode_id, seq: row.seq, at: row.at, hash: row.hash, prevHash: row.prev_hash });
      });
  }

  // Deterministic recall. Each episode is scored by the overlap of its own
  // stems with the query's stems, in integer basis points. Ties break on
  // recency, then on sequence, so the order never depends on map iteration.
  function recall(scope, { objective, limit = 5, profileLimit = 32 } = {}) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    if (!nonEmptyText(objective, 2000)) deny('INVALID_MEMORY_QUERY');
    if (!integer(limit, 1, 16) || !integer(profileLimit, 1, MAX_PROFILE)) deny('INVALID_MEMORY_QUERY');
    const query = stems(objective);
    const rows = db.prepare('SELECT * FROM muse_episodes WHERE actor=? AND tenant=? ORDER BY seq DESC').all(scope.actor, scope.tenant);
    const scored = rows.map(row => {
      const body = JSON.parse(row.body);
      const doc = stems(body.objective + ' ' + body.outcome + ' ' + body.tools.join(' '));
      let shared = 0;
      for (const s of query) if (doc.has(s)) shared += 1;
      const score = query.size === 0 || doc.size === 0 ? 0 : Math.floor(10000 * shared / (query.size + doc.size));
      return { ...body, episodeId: row.episode_id, seq: row.seq, at: row.at, hash: row.hash, prevHash: row.prev_hash, score };
    });
    scored.sort((a, b) => b.score - a.score || b.at - a.at || b.seq - a.seq);
    return Object.freeze({
      profile: Object.freeze(profile(scope).slice(0, profileLimit)),
      episodes: Object.freeze(scored.slice(0, limit))
    });
  }

  function verify(scope) {
    if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
    const rows = db.prepare('SELECT * FROM muse_episodes WHERE actor=? AND tenant=? ORDER BY seq').all(scope.actor, scope.tenant);
    let prevHash = GENESIS;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.seq !== i + 1) return Object.freeze({ ok: false, episodes: rows.length, reason: 'SEQ_GAP' });
      if (row.prev_hash !== prevHash) return Object.freeze({ ok: false, episodes: rows.length, reason: 'BROKEN_LINK' });
      const expected = episodeHash(prevHash, { seq: row.seq, episodeId: row.episode_id, at: row.at, body: row.body });
      if (expected !== row.hash) return Object.freeze({ ok: false, episodes: rows.length, reason: 'HASH_MISMATCH' });
      prevHash = row.hash;
    }
    return Object.freeze({ ok: true, episodes: rows.length, head: prevHash });
  }

  function close() { if (closed) return; db.close(); closed = true; }
  return Object.freeze({ setProfile, profile, recordEpisode, episodes, recall, verify, close });
}

export { MAX_PROFILE, MAX_EPISODES };
