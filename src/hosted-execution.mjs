// The hosted execution path: one mission, two hosts, one authenticated
// tenant.
//
// Everything the hosted subsystem has today is either a rehearsal of a
// contract or a dormant review candidate, and the two are never joined. The
// tenant plan is a plan; the row-level-security policy reads a session
// claim that no code in this repository sets; the durable scheduler keeps
// its ledger in SQLite with no tenant column at all; and the cross-host
// lease models the takeover contract but nothing acquires one.
//
// This module joins them, locally and honestly.
//
//   * The tenant is derived from a verified principal. Never from a
//     caller's label. A principal for another tenant does not find the work
//     at all, because the work is keyed by the tenant the principal signed.
//
//   * The work is durable. It lives in a SQLite file with synchronous=FULL
//     and it survives the death of the process that wrote it.
//
//   * A second host can take the work over. The lease is fenced, the fence
//     is monotonic, and the host that takes over holds a strictly higher
//     fence than the host it replaced. The host that was replaced cannot
//     settle the work afterwards: its fence is dead.
//
// What this does not close: this is two operating-system processes against
// one SQLite file on one filesystem, not two machines. It exercises the
// takeover protocol, the fence and the tenant binding, and it does not
// exercise a network partition, a clock skew between hosts, a replicated
// store, a failover of a database, or PostgreSQL row-level security. The
// tenant is a signed string rather than the UUID the hosted policy expects
// in its session claim, so the bridge from a verified principal to
// `app.tenant_id` is still not built here.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { scopeFromPrincipal } from './mission-identity.mjs';
import { createPrincipalAuthority } from './principal.mjs';

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const workIdOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && value.isWellFormed() && !value.includes('\0');

export const HOSTED_EXECUTION_SCHEMA = 'eternyx-hosted-execution-v1';
export const DEFAULT_LEASE_MS = 30000;

// The store.
//
// One SQLite file holds the work, the claims and an append-only,
// hash-chained log of everything that happened to them. The file is opened
// with synchronous=FULL and every write is a BEGIN IMMEDIATE transaction,
// so a work item that a dead process wrote is still there for the next
// host.
export function openHostedExecution(path, { clock = Date.now, leaseMs = DEFAULT_LEASE_MS, random = Math.random } = {}) {
  if (typeof path !== 'string' || path.length === 0) deny('INVALID_HOSTED_EXECUTION_PATH');
  if (typeof clock !== 'function') deny('INVALID_HOSTED_EXECUTION_CLOCK');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > 3600000) deny('INVALID_HOSTED_EXECUTION_LEASE');
  if (typeof random !== 'function') deny('INVALID_HOSTED_EXECUTION_RANDOM');

  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=FULL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=2000');
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_work(
    tenant TEXT NOT NULL,
    work_id TEXT NOT NULL,
    objective TEXT NOT NULL,
    state TEXT NOT NULL,
    fence INTEGER NOT NULL DEFAULT 0,
    claim_id TEXT,
    host_id TEXT,
    lease_until INTEGER,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(tenant, work_id))`);
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    tenant TEXT NOT NULL,
    work_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

  let chain = (db.prepare('SELECT value FROM hosted_meta WHERE key=?').get('head_hash')?.value) ?? '0'.repeat(64);
  let closed = false;
  let last = 0;

  function now() {
    const t = clock();
    if (!Number.isSafeInteger(t) || t < 0) deny('INVALID_HOSTED_EXECUTION_CLOCK');
    if (t < last) deny('CLOCK_SKEW_REFUSED');
    last = t;
    return t;
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* the transaction was never open */ }
      throw error;
    }
  }

  function append(tenant, workId, kind, detail) {
    const at = now();
    // The head of the chain is read inside the transaction, not from a
    // cached value: another host may have appended events since this
    // process opened the store.
    const head = db.prepare('SELECT value FROM hosted_meta WHERE key=?').get('head_hash')?.value ?? '0'.repeat(64);
    const payload = sha(JSON.stringify(detail ?? null));
    const entryHash = sha(['hosted-execution-v1', at, tenant, workId, kind, payload, head].join('\u0000'));
    db.prepare('INSERT INTO hosted_events(at,tenant,work_id,kind,detail,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?)')
      .run(at, tenant, workId, kind, payload, head, entryHash);
    chain = entryHash;
    db.prepare('INSERT INTO hosted_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('head_hash', chain);
  }

  function row(tenant, workId) {
    return db.prepare('SELECT * FROM hosted_work WHERE tenant=? AND work_id=?').get(tenant, workId) ?? null;
  }

  // The tenant is derived from a verified principal and never from a
  // caller's label. A caller that says it is somebody else is ignored: the
  // principal is the only thing that names the tenant.
  function scopeOf(authority, token) {
    if (!authority || typeof authority.verify !== 'function') deny('INVALID_HOSTED_EXECUTION_AUTHORITY');
    if (typeof token !== 'string' || token.length === 0) deny('HOSTED_TOKEN_REQUIRED');
    const principal = authority.verify(token);
    return scopeFromPrincipal(principal);
  }

  function requireWork(tenant, workId) {
    if (!workIdOK(workId)) deny('INVALID_HOSTED_WORK_ID');
    const found = row(tenant, workId);
    // A work item that belongs to another tenant does not exist for this
    // tenant. It is not refused: refusing it would confirm that it exists.
    if (!found) deny('HOSTED_WORK_NOT_FOUND');
    return found;
  }

  return Object.freeze({
    leaseMs,

    // Submit a piece of work for a tenant. The objective is the operator's
    // own words and it is stored with the work item.
    submit({ authority, token, workId, objective }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      if (!text(objective, 2000)) deny('INVALID_HOSTED_OBJECTIVE');
      const scope = scopeOf(authority, token);
      const t = now();
      return tx(() => {
        const existing = row(scope.tenant, workId);
        if (existing) {
          // A work item is submitted once. Re-submitting it under a
          // different objective would be a replay of somebody else's work.
          if (existing.objective !== objective) deny('HOSTED_WORK_EXISTS');
          return { workId, tenant: scope.tenant, state: existing.state, resubmitted: true };
        }
        db.prepare('INSERT INTO hosted_work(tenant,work_id,objective,state,fence,created_at,updated_at) VALUES(?,?,?,?,0,?,?)')
          .run(scope.tenant, workId, objective, 'pending', t, t);
        append(scope.tenant, workId, 'submitted', { objective });
        return { workId, tenant: scope.tenant, state: 'pending', resubmitted: false };
      });
    },

    // Claim the work.
    //
    // A live lease is refused: the work is already being done. An expired
    // lease is a takeover: the fence moves up, the claim changes hands, and
    // the event log records who replaced whom. A host that presents the
    // wrong tenant never reaches the row, so it cannot take over work that
    // belongs to somebody else.
    claim({ authority, token, workId, hostId }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      if (!label(hostId)) deny('INVALID_HOSTED_HOST_ID');
      const scope = scopeOf(authority, token);
      const t = now();
      return tx(() => {
        const found = requireWork(scope.tenant, workId);
        if (found.state === 'settled') deny('HOSTED_WORK_ALREADY_SETTLED');
        if (found.state === 'leased' && found.lease_until > t) deny('HOSTED_WORK_ALREADY_LEASED');
        const takeover = found.state === 'leased';
        const fence = found.fence + 1;
        const claimId = randomUUID();
        const leaseUntil = t + leaseMs;
        db.prepare('UPDATE hosted_work SET state=?, fence=?, claim_id=?, host_id=?, lease_until=?, updated_at=? WHERE tenant=? AND work_id=?')
          .run('leased', fence, claimId, hostId, leaseUntil, t, scope.tenant, workId);
        append(scope.tenant, workId, takeover ? 'taken-over' : 'claimed', { hostId, fence, previousHostId: found.host_id ?? null, previousFence: found.fence });
        return {
          workId,
          tenant: scope.tenant,
          fence,
          claimId,
          hostId,
          leaseUntil,
          takeover,
          previousHostId: found.host_id ?? null,
          previousFence: found.fence
        };
      });
    },

    // Extend a lease. The fence and the claim id must both still be the
    // current ones.
    renew({ authority, token, workId, claimId, fence }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      const scope = scopeOf(authority, token);
      const t = now();
      return tx(() => {
        const found = requireWork(scope.tenant, workId);
        if (found.state !== 'leased') deny('HOSTED_CLAIM_LOST');
        if (found.fence !== fence || found.claim_id !== claimId) deny('HOSTED_FENCE_LOST');
        if (found.lease_until <= t) deny('HOSTED_LEASE_EXPIRED');
        const leaseUntil = t + leaseMs;
        db.prepare('UPDATE hosted_work SET lease_until=?, updated_at=? WHERE tenant=? AND work_id=?').run(leaseUntil, t, scope.tenant, workId);
        append(scope.tenant, workId, 'renewed', { fence });
        return { workId, tenant: scope.tenant, fence, leaseUntil };
      });
    },

    // Settle the work. The claim that settles it must be the current claim:
    // a host that was replaced cannot settle the work afterwards.
    settle({ authority, token, workId, claimId, fence, result }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      if (!text(result, 4096)) deny('INVALID_HOSTED_RESULT');
      const scope = scopeOf(authority, token);
      const t = now();
      return tx(() => {
        const found = requireWork(scope.tenant, workId);
        if (found.state === 'settled') deny('HOSTED_WORK_ALREADY_SETTLED');
        if (found.state !== 'leased') deny('HOSTED_CLAIM_LOST');
        if (found.fence !== fence || found.claim_id !== claimId) deny('HOSTED_FENCE_LOST');
        // A lease that has expired is not a lease. A host that let its lease
        // lapse no longer holds the work, even if nobody has taken it over
        // yet: it must claim again and get a new fence.
        if (found.lease_until === null || found.lease_until <= t) deny('HOSTED_LEASE_EXPIRED');
        db.prepare('UPDATE hosted_work SET state=?, result=?, lease_until=NULL, updated_at=? WHERE tenant=? AND work_id=?')
          .run('settled', result, t, scope.tenant, workId);
        append(scope.tenant, workId, 'settled', { fence, result });
        return { workId, tenant: scope.tenant, state: 'settled', fence };
      });
    },

    // What a tenant can see. It is scoped by the tenant the principal
    // signed, so a foreign tenant sees nothing at all.
    list({ authority, token }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      const scope = scopeOf(authority, token);
      return db.prepare('SELECT work_id,objective,state,fence,host_id,lease_until,result,created_at,updated_at FROM hosted_work WHERE tenant=? ORDER BY created_at, work_id')
        .all(scope.tenant)
        .map(entry => ({ ...entry, tenant: scope.tenant }));
    },

    inspect({ authority, token, workId }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      const scope = scopeOf(authority, token);
      const found = requireWork(scope.tenant, workId);
      return { ...found, tenant: scope.tenant };
    },

    // The event log of a tenant's work.
    events({ authority, token, workId }) {
      if (closed) deny('HOSTED_EXECUTION_CLOSED');
      const scope = scopeOf(authority, token);
      if (!workIdOK(workId)) deny('INVALID_HOSTED_WORK_ID');
      return db.prepare('SELECT seq,at,tenant,work_id,kind,detail,prev_hash,entry_hash FROM hosted_events WHERE tenant=? AND work_id=? ORDER BY seq')
        .all(scope.tenant, workId)
        .map(entry => ({ ...entry, tenant: scope.tenant }));
    },

    // Recompute the chain. Verification fails closed at the first break.
    verify() {
      const entries = db.prepare('SELECT seq,at,tenant,work_id,kind,detail,prev_hash,entry_hash FROM hosted_events ORDER BY seq').all();
      let prev = '0'.repeat(64);
      for (const entry of entries) {
        if (entry.prev_hash !== prev) return { valid: false, brokenAt: entry.seq, reason: 'PREV_HASH_MISMATCH', events: entries.length };
        const expected = sha(['hosted-execution-v1', entry.at, entry.tenant, entry.work_id, entry.kind, entry.detail, prev].join('\u0000'));
        if (expected !== entry.entry_hash) return { valid: false, brokenAt: entry.seq, reason: 'ENTRY_HASH_MISMATCH', events: entries.length };
        prev = entry.entry_hash;
      }
      return { valid: true, brokenAt: null, reason: null, events: entries.length, headHash: prev };
    },

    close() {
      if (closed) return;
      closed = true;
      try { db.close(); } catch { /* already closed */ }
    }
  });
}

// Issue a principal for a tenant, for the operator surfaces and for the
// rehearsal. The key is the operator's; the token is the tenant's.
export function issueHostedPrincipal(authority, { subject, tenant, role = 'operator', ttlMs = 600000 } = {}) {
  if (!authority || typeof authority.issue !== 'function') deny('INVALID_HOSTED_EXECUTION_AUTHORITY');
  if (!label(subject) || !label(tenant)) deny('INVALID_HOSTED_PRINCIPAL');
  const issued = authority.issue({ sub: subject, tenant, role, ttlMs });
  return issued.token;
}

export { createPrincipalAuthority };
