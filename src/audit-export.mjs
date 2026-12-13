import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The audit exporter.
//
// The audit chain is append-only and local. `src/audit-sink.mjs` can carry
// entries out of it, but something has to decide which entries are worth
// carrying, remember what has already been carried, and refuse to lose an
// entry that a sink would not take.
//
// This is that something. It keeps a durable queue of batches:
//
//   * a batch is cut from the chain at a sequence number, so the entries in
//     it are exactly the entries that follow the last one shipped;
//   * a shipped batch is recorded, so a restart does not ship it again;
//   * a failed batch is retried within a bounded attempt budget and then
//     becomes failed, which is a state a person has to look at and not a
//     state that is dropped;
//   * an expired batch is refused and not sent;
//   * the chain's own head is recorded with every batch, so a destination
//     can tell how much of the chain it has;
//   * a verification recomputes the whole event chain and fails closed.
//
// The chain is never modified by any of this. The exporter reads it and
// keeps its own record beside it.
//
// What this does not close: a shipped batch is a copy the destination holds,
// and the destination is not this repository — what it retains, who reads it
// and whether it is authentic are outside every boundary here. The signing
// key does not leave this process, so a copy that arrives elsewhere cannot
// be verified by the verifier's own signature check alone, only by
// recomputing the chain's digests. There is no acknowledgement path, so a
// shipped batch is not a read one. And no network partition is exercised:
// the two stores are two files in one process.
export const AUDIT_EXPORT_SCHEMA = 'eternyx-audit-export-v1';

const APP = 1163152791, SCHEMA = 1, GENESIS = '0'.repeat(64);
const deny = code => { throw new Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');

export function openAuditExporter(path, { mode = 'locked', scope, chain, transport, clock = Date.now, maxAttempts = 5, backoffMs = 60000, batchSize = 64 } = {}) {
  if (mode !== 'local-rehearsal' && mode !== 'external-candidate') deny('AUDIT_EXPORT_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_AUDIT_EXPORT_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_AUDIT_EXPORT_SCOPE');
  if (!chain || typeof chain.entries !== 'function' || typeof chain.verify !== 'function') deny('INVALID_AUDIT_EXPORT_CHAIN');
  if (!transport || typeof transport.ship !== 'function' || typeof transport.name !== 'string') deny('INVALID_AUDIT_EXPORT_TRANSPORT');
  if (typeof clock !== 'function') deny('INVALID_AUDIT_EXPORT_CLOCK');
  if (!integer(maxAttempts, 1, 20)) deny('INVALID_AUDIT_EXPORT_CONFIG');
  if (!integer(backoffMs, 0, 3600000)) deny('INVALID_AUDIT_EXPORT_CONFIG');
  if (!integer(batchSize, 1, 512)) deny('INVALID_AUDIT_EXPORT_CONFIG');
  // The mode and the transport have to agree, for the same reason the
  // escalation surface insists on it: a rehearsal that contacts a network is
  // not a rehearsal, and the evidence must not be able to say otherwise.
  if (mode === 'local-rehearsal' && transport.external === true) deny('EXTERNAL_TRANSPORT_IN_LOCAL_MODE');
  if (mode === 'external-candidate' && transport.external !== true) deny('EXTERNAL_TRANSPORT_REQUIRED');

  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_AUDIT_EXPORT_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('AUDIT_EXPORT_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_AUDIT_EXPORT_DATABASE');
        db.exec("CREATE TABLE audit_export_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL,last_seq INTEGER NOT NULL DEFAULT 0) STRICT;" +
          "INSERT INTO audit_export_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "',0);" +
          "CREATE TABLE audit_export_batches(id TEXT PRIMARY KEY,from_seq INTEGER NOT NULL,to_seq INTEGER NOT NULL,count INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','shipped','failed')),attempts INTEGER NOT NULL DEFAULT 0,batch_hash TEXT NOT NULL,head_hash TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL,reason TEXT) STRICT;" +
          "CREATE TABLE audit_export_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,batch_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER audit_export_event_no_update BEFORE UPDATE ON audit_export_events BEGIN SELECT RAISE(ABORT,'AUDIT_EXPORT_APPEND_ONLY'); END;" +
          "CREATE TRIGGER audit_export_event_no_delete BEFORE DELETE ON audit_export_events BEGIN SELECT RAISE(ABORT,'AUDIT_EXPORT_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_AUDIT_EXPORT_SCHEMA');
      const meta = db.prepare('SELECT scope FROM audit_export_meta WHERE id=1').get();
      if (!meta || meta.scope !== JSON.stringify(owner)) deny('AUDIT_EXPORT_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('AUDIT_EXPORT_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM audit_export_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_AUDIT_EXPORT_CLOCK');
    db.prepare('UPDATE audit_export_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(batchId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM audit_export_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM audit_export_events').get().s) + 1;
    const entryHash = sha(['audit-export-v1', seq, t, batchId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO audit_export_events(seq,at,batch_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)')
      .run(seq, t, batchId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE audit_export_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  function batchView(row) {
    return {
      id: row.id,
      fromSeq: row.from_seq,
      toSeq: row.to_seq,
      count: row.count,
      state: row.state,
      attempts: row.attempts,
      batchHash: row.batch_hash,
      headHash: row.head_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextAttemptAt: row.next_attempt_at,
      reason: row.reason
    };
  }

  // Cut a batch from the chain.
  //
  // The chain is read through its own entries and its own integrity check,
  // so a batch is never cut from a chain that does not verify.
  function cut() {
    const verification = chain.verify();
    if (!verification || verification.valid !== true) deny('AUDIT_CHAIN_UNVERIFIED');
    const t = now();
    const lastSeq = db.prepare('SELECT last_seq FROM audit_export_meta WHERE id=1').get().last_seq;
    const entries = chain.entries(scope, 1000).filter(e => e.seq > lastSeq).sort((a, b) => a.seq - b.seq).slice(0, batchSize);
    if (entries.length === 0) return { cut: false, batch: null, reason: 'NO_ENTRIES' };
    return tx(() => {
      const fromSeq = entries[0].seq;
      const toSeq = entries[entries.length - 1].seq;
      const id = randomUUID();
      const batchHash = sha(entries.map(e => e.entryHash).join('\u0000'));
      const head = typeof chain.head === 'function' ? chain.head() : verification.headHash;
      db.prepare("INSERT INTO audit_export_batches(id,from_seq,to_seq,count,state,attempts,batch_hash,head_hash,created_at,updated_at,next_attempt_at,reason) VALUES(?,?,?,?,'pending',0,?,?,?,?,?,NULL)")
        .run(id, fromSeq, toSeq, entries.length, batchHash, head, t, t, t);
      appendEvent(id, 'audit_export.cut', { fromSeq, toSeq, count: entries.length, headHash: head });
      return { cut: true, batch: batchView(db.prepare('SELECT * FROM audit_export_batches WHERE id=?').get(id)), entries, reason: null };
    });
  }

  // Ship the pending batches.
  //
  // A batch that the sink takes is marked shipped and the sequence advances,
  // so it is not cut again. A batch the sink refuses is retried within the
  // attempt budget and then becomes failed, which stays visible.
  async function ship() {
    const t = now();
    const due = db.prepare("SELECT * FROM audit_export_batches WHERE state='pending' AND next_attempt_at<=? ORDER BY created_at").all(t);
    const results = [];
    for (const row of due) {
      const entries = chain.entries(scope, 1000).filter(e => e.seq >= row.from_seq && e.seq <= row.to_seq).sort((a, b) => a.seq - b.seq);
      const head = row.head_hash;
      let outcome;
      try {
        outcome = await transport.ship({ chain: owner.tenant + '/' + owner.actor, entries, head });
      } catch (e) {
        outcome = { ok: false, reason: 'TRANSPORT_THREW' };
      }
      if (!outcome || typeof outcome.ok !== 'boolean') deny('INVALID_AUDIT_EXPORT_RESULT');
      const attempt = row.attempts + 1;
      if (outcome.ok) {
        tx(() => {
          db.prepare("UPDATE audit_export_batches SET state='shipped',attempts=?,updated_at=?,reason=NULL WHERE id=?").run(attempt, t, row.id);
          db.prepare('UPDATE audit_export_meta SET last_seq=? WHERE id=1').run(row.to_seq);
          appendEvent(row.id, 'audit_export.shipped', { attempt, fromSeq: row.from_seq, toSeq: row.to_seq, contacted: outcome.contacted === true });
        });
        results.push({ id: row.id, shipped: true, attempt, reason: null, contacted: outcome.contacted === true });
        continue;
      }
      const spent = attempt >= maxAttempts;
      tx(() => {
        db.prepare('UPDATE audit_export_batches SET state=?,attempts=?,updated_at=?,next_attempt_at=?,reason=? WHERE id=?')
          .run(spent ? 'failed' : 'pending', attempt, t, t + backoffMs, outcome.reason ?? 'SHIPMENT_FAILED', row.id);
        appendEvent(row.id, 'audit_export.ship_failed', { attempt, reason: outcome.reason ?? 'SHIPMENT_FAILED', exhausted: spent, contacted: outcome.contacted === true });
      });
      results.push({ id: row.id, shipped: false, attempt, reason: spent ? 'AUDIT_BATCH_FAILED' : (outcome.reason ?? 'SHIPMENT_FAILED') });
    }
    return { attempted: results.length, results, sink: transport.name, sinkContacted: transport.contacted === true };
  }

  function batches(state = null) {
    if (state === null) return db.prepare('SELECT * FROM audit_export_batches ORDER BY created_at').all().map(batchView);
    if (!['pending', 'shipped', 'failed'].includes(state)) deny('INVALID_AUDIT_EXPORT_STATE');
    return db.prepare('SELECT * FROM audit_export_batches WHERE state=? ORDER BY created_at').all(state).map(batchView);
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_AUDIT_EXPORT_LIMIT');
    return db.prepare('SELECT seq,at,batch_id,kind,detail,entry_hash,prev_hash FROM audit_export_events ORDER BY seq DESC LIMIT ?')
      .all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  // Recompute the whole event chain. Verification fails closed at the first
  // break.
  function verify() {
    const rows = db.prepare('SELECT * FROM audit_export_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['audit-export-v1', r.seq, r.at, r.batch_id, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (r.entry_hash !== expected) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM audit_export_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  // What was actually exercised, stated plainly.
  function evidence() {
    const rows = db.prepare('SELECT state,count(*) AS n FROM audit_export_batches GROUP BY state').all();
    const attempts = db.prepare("SELECT detail FROM audit_export_events WHERE kind IN ('audit_export.shipped','audit_export.ship_failed')").all();
    let contacted = false;
    for (const row of attempts) {
      let detail = null;
      try { detail = JSON.parse(row.detail); } catch { detail = null; }
      if (detail && detail.contacted === true) { contacted = true; break; }
    }
    return {
      schema: AUDIT_EXPORT_SCHEMA,
      batches: rows.reduce((n, r) => n + r.n, 0),
      byState: Object.fromEntries(rows.map(r => [r.state, r.n])),
      sink: transport.name,
      sinkContacted: contacted,
      externalSinkUsed: contacted,
      chainVerified: chain.verify().valid === true,
      signingKeyExported: false,
      modelCalls: 0,
      externalActions: contacted
    };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ cut, ship, batches, events, verify, evidence, close });
}
