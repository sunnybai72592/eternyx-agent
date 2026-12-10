import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The cross-host lease.
//
// The durable mission scheduler owns the truth about who may run what, but it
// can only see the process it runs in. Two hosts on two machines, both
// talking to one shared store, both believing they own the same queue, is the
// classic double-execution bug. A local file lock cannot fix it: each host
// has its own filesystem.
//
// This module is the local rehearsal of that contract. It holds named leases
// with a holder identity, a monotonic fence token and an end time, and it
// enforces the same three rules as the hosted PostgreSQL candidate in
// db/hosted-lease-candidate.sql:
//
//   1. Acquisition is exclusive. A live lease held by another host is never
//      handed to a second host, no matter how many hosts ask.
//   2. Every acquisition is fenced. The fence increases on every acquisition.
//      A holder that was taken over can neither renew nor release, because
//      its fence is no longer the current one.
//   3. Expiry is explicit. A lease that runs out is reaped by a recorded
//      function and the reaping is an event in a hash-chained log.
//
// The local store is a rehearsal, not a distributed lock: it is a single
// SQLite file on one filesystem, so it cannot arbitrate between real hosts.
// What it does is make the semantics executable and testable offline, so the
// hosted candidate and the local runtime can be held to one contract instead
// of two drifting ones.
const APP = 1163152767, SCHEMA = 1, GENESIS = '0'.repeat(64);
const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const holderLabel = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');

export function openHostedLease(path, { mode = 'locked', clock = Date.now } = {}) {
  if (mode !== 'local-rehearsal') deny('LEASE_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_LEASE_CONFIG');
  if (typeof clock !== 'function') deny('INVALID_LEASE_CLOCK');
  try { if (!lstatSync(path).isFile()) deny('INVALID_LEASE_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('LEASE_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_LEASE_DATABASE');
        db.exec("CREATE TABLE lease_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO lease_meta VALUES(1,0,'" + GENESIS + "'); CREATE TABLE leases(name TEXT PRIMARY KEY,holder TEXT NOT NULL,fence INTEGER NOT NULL CHECK(fence>=1),state TEXT NOT NULL CHECK(state IN ('held','released')),acquired_at INTEGER NOT NULL,expires_at INTEGER,updated_at INTEGER NOT NULL,CHECK((state='held')=(expires_at IS NOT NULL))) STRICT; CREATE INDEX lease_expiry ON leases(expires_at) WHERE state='held'; CREATE TABLE lease_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('acquired','renewed','released','expired')),holder TEXT NOT NULL,fence INTEGER NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT; CREATE TRIGGER lease_event_no_update BEFORE UPDATE ON lease_events BEGIN SELECT RAISE(ABORT,'LEASE_APPEND_ONLY'); END; CREATE TRIGGER lease_event_no_delete BEFORE DELETE ON lease_events BEGIN SELECT RAISE(ABORT,'LEASE_APPEND_ONLY'); END; PRAGMA application_id=1163152767; PRAGMA user_version=1;");
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_LEASE_SCHEMA');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('LEASE_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }
  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM lease_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_CLOCK');
    db.prepare('UPDATE lease_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(name, kind, holder, fence, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM lease_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM lease_events').get().s) + 1;
    const entryHash = sha(['lease-v1', seq, t, name, kind, holder, fence, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO lease_events(seq,at,name,kind,holder,fence,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(seq, t, name, kind, holder, fence, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE lease_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }
  const row = name => db.prepare('SELECT * FROM leases WHERE name=?').get(name);
  // Acquire a lease. Exclusive, fenced, and monotonic.
  function acquire(name, holder, ttlMs) {
    if (!label(name)) deny('INVALID_LEASE_NAME');
    if (!holderLabel(holder)) deny('INVALID_LEASE_HOLDER');
    if (!integer(ttlMs, 1, 300000)) deny('INVALID_LEASE_TTL');
    return tx(() => {
      const t = now(), current = row(name);
      if (current && current.state === 'held' && current.expires_at > t) deny('LEASE_HELD');
      const fence = current ? current.fence + 1 : 1;
      const expiresAt = t + ttlMs;
      if (current) db.prepare("UPDATE leases SET holder=?,fence=?,state='held',acquired_at=?,expires_at=?,updated_at=? WHERE name=?").run(holder, fence, t, expiresAt, t, name);
      else db.prepare("INSERT INTO leases(name,holder,fence,state,acquired_at,expires_at,updated_at) VALUES(?,?,?,'held',?,?,?)").run(name, holder, fence, t, expiresAt, t);
      appendEvent(name, 'acquired', holder, fence, { expiresAt, ttlMs });
      return { name, holder, fence, state: 'held', expiresAt };
    });
  }
  // Renew a lease. Only the current fence holder may renew, and a lease that
  // already ran out cannot be renewed back to life.
  function renew(name, holder, fence, ttlMs) {
    if (!label(name)) deny('INVALID_LEASE_NAME');
    if (!holderLabel(holder)) deny('INVALID_LEASE_HOLDER');
    if (!integer(fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_LEASE_FENCE');
    if (!integer(ttlMs, 1, 300000)) deny('INVALID_LEASE_TTL');
    return tx(() => {
      const t = now(), current = row(name);
      if (!current || current.state !== 'held' || current.holder !== holder || current.fence !== fence) deny('LEASE_FENCE_LOST');
      if (current.expires_at <= t) deny('LEASE_EXPIRED');
      const expiresAt = t + ttlMs;
      db.prepare('UPDATE leases SET expires_at=?,updated_at=? WHERE name=?').run(expiresAt, t, name);
      appendEvent(name, 'renewed', holder, fence, { expiresAt });
      return expiresAt;
    });
  }
  // Release a lease. Only the current fence holder may release, so a host
  // that was already fenced out cannot release the lease of its successor.
  function release(name, holder, fence) {
    if (!label(name)) deny('INVALID_LEASE_NAME');
    if (!holderLabel(holder)) deny('INVALID_LEASE_HOLDER');
    if (!integer(fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_LEASE_FENCE');
    return tx(() => {
      const t = now(), current = row(name);
      if (!current || current.holder !== holder || current.fence !== fence) deny('LEASE_FENCE_LOST');
      db.prepare("UPDATE leases SET state='released',expires_at=NULL,updated_at=? WHERE name=?").run(t, name);
      appendEvent(name, 'released', holder, fence, { releasedAt: t });
      return { name, holder, fence, state: 'released' };
    });
  }
  // Reap the leases that ran out. Expiry is recorded, never silent.
  function expireDue() {
    return tx(() => {
      const t = now();
      const due = db.prepare("SELECT name,holder,fence FROM leases WHERE state='held' AND expires_at IS NOT NULL AND expires_at<=?").all(t);
      for (const lease of due) {
        db.prepare("UPDATE leases SET state='released',expires_at=NULL,updated_at=? WHERE name=?").run(t, lease.name);
        appendEvent(lease.name, 'expired', lease.holder, lease.fence, { reason: 'LEASE_EXPIRED', expiredAt: t });
      }
      return { expired: due.length };
    });
  }
  // The current holder of every lease.
  function holders() {
    return tx(() => db.prepare('SELECT name,holder,fence,state,acquired_at,expires_at,updated_at FROM leases ORDER BY name').all());
  }
  function inspect(name) {
    if (!label(name)) deny('INVALID_LEASE_NAME');
    return tx(() => row(name) ?? null);
  }
  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_LEASE_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,name,kind,holder,fence,detail,entry_hash,prev_hash FROM lease_events ORDER BY seq DESC LIMIT ?').all(limit).map(e => ({ ...e, detail: JSON.parse(e.detail) })));
  }
  // Recompute the whole event chain. Verification fails closed at the first
  // broken payload digest, broken link or broken head.
  function verify() {
    const rows = db.prepare('SELECT * FROM lease_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of rows) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['lease-v1', e.seq, e.at, e.name, e.kind, e.holder, e.fence, e.payload_hash, e.prev_hash].join('\u0000'));
      if (expected !== e.entry_hash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM lease_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }
  function close() { if (closed) return; db.close(); closed = true; }
  return Object.freeze({ acquire, renew, release, expireDue, holders, inspect, events, verify, close });
}
