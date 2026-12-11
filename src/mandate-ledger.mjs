// The shared mandate ledger.
//
// The autonomy supervisor in `src/autonomy-supervisor.mjs` installs a
// mandate, approves it once, and then runs it unattended inside fixed
// bounds. That is real autonomy, and it is autonomy on one host: the
// supervisor's whole truth is one SQLite file, and one file cannot arbitrate
// between two machines. Two hosts with the same mandate would each believe
// they owned it, and each would count its own cycles and its own executions
// against its own budget while the machine carried the load of both.
//
// The lease in `src/hosted-lease.mjs` already proved the shape of the
// answer on one filesystem: a lease is exclusive, every acquisition is
// fenced, and expiry is explicit. This module is that contract for a
// mandate, with the parts a mandate needs that a plain lease does not:
//
//   1. Slots, not one lease. A mandate may permit several concurrent
//      workers, so the ledger arbitrates slots inside the mandate. A slot is
//      held by at most one host at a time, and the slots are the mandate's
//      own bound, so the number of hosts running the mandate is the number
//      the mandate allowed.
//
//   2. A fence on every grant. The fence increases on every acquisition.
//      A host that was paused past its grant and comes back cannot renew,
//      cannot release and cannot reserve an action, because the fence it
//      holds is no longer the current one. Without this, a resurrected host
//      could run work that the host that legitimately took over also ran.
//
//   3. Duplicate-action prevention across hosts. Every action carries a
//      derived key, and the key is reserved in the ledger before the action
//      runs. Two hosts that would do the same action — the same effect, the
//      same target, the same body — cannot both do it: the second is
//      refused. The ledger is the only place that knows, so the answer is
//      the same on every host.
//
//   4. An ambiguous action is never retried. A reservation that was never
//      settled stays reserved. The action may have happened. Nobody knows,
//      so the system does not guess and does not re-run it; a human decides,
//      and the decision is recorded.
//
// The store is a local file, so it is a rehearsal of the contract and not a
// distributed lock: one filesystem cannot arbitrate between two machines
// either. What it does is make the semantics executable and testable
// offline, so a hosted candidate and the local runtime can be held to one
// contract instead of two drifting ones.
//
// What this does not close: the ledger is one file on one host, so two real
// machines still cannot share it. The host identity is a label the caller
// supplies and is not an authenticated principal. A grant is a promise
// about a slot and not a proof that the holder is still alive; liveness is
// decided by expiry, and a host that is alive but slow loses its grant
// anyway. The ledger arbitrates mandates and it does not run the work: the
// mandate's bounds, its tools and its budget are the supervisor's, and a
// grant here says nothing about whether the holder would honour them.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

export const MANDATE_LEDGER_SCHEMA = 'eternyx-mandate-ledger-v1';
export const MANDATE_LEDGER_ACTION_SCHEMA = 'eternyx-mandate-ledger-action-v1';

const APP = 1163152790, SCHEMA = 1, GENESIS = '0'.repeat(64), MAX_SLOTS = 16;
const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');

// The derived action key.
//
// It is derived, never supplied, so the caller cannot choose to make two
// different actions share a key and cannot choose to make the same action
// look like two. The mandate is part of it, so one mandate's action can
// never replay another's.
export function deriveMandateActionKey({ mandateId, kind, target, bodyHash }) {
  return sha(JSON.stringify({ mandateId, kind, target, bodyHash }));
}

// The action kinds a mandate may reserve. The kind is part of the key, so
// a read and a write of the same target are different actions.
export const MANDATE_ACTION_KINDS = Object.freeze(['read', 'write', 'execute', 'external']);

export function openMandateLedger(path, { mode = 'locked', scope, clock = Date.now, maxSlots = 4 } = {}) {
  if (mode !== 'local-rehearsal') deny('LEDGER_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_LEDGER_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_LEDGER_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_LEDGER_CLOCK');
  if (!integer(maxSlots, 1, MAX_SLOTS)) deny('INVALID_LEDGER_CONFIG');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_LEDGER_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('LEDGER_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_LEDGER_DATABASE');
        db.exec(
          "CREATE TABLE ledger_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL,fence INTEGER NOT NULL DEFAULT 0) STRICT;" +
          "INSERT INTO ledger_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "',0);" +
          'CREATE TABLE hosts(host_id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN (\'registered\',\'retired\')),registered_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL) STRICT;' +
          'CREATE TABLE mandates(mandate_id TEXT PRIMARY KEY,manifest_hash TEXT NOT NULL,level INTEGER NOT NULL CHECK(level>=4 AND level<=5),max_slots INTEGER NOT NULL CHECK(max_slots>=1 AND max_slots<=' + MAX_SLOTS + '),state TEXT NOT NULL CHECK(state IN (\'installed\',\'retired\')),installed_at INTEGER NOT NULL,expires_at INTEGER NOT NULL) STRICT;' +
          'CREATE TABLE grants(mandate_id TEXT NOT NULL,slot INTEGER NOT NULL,host_id TEXT NOT NULL,fence INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN (\'held\',\'released\')),granted_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(mandate_id,slot)) STRICT;' +
          'CREATE INDEX grant_expiry ON grants(state,expires_at);' +
          'CREATE TABLE actions(action_key TEXT PRIMARY KEY,mandate_id TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,host_id TEXT NOT NULL,fence INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN (\'reserved\',\'settled\',\'abandoned\')),reserved_at INTEGER NOT NULL,settled_at INTEGER,result_hash TEXT) STRICT;' +
          'CREATE INDEX action_mandate ON actions(mandate_id,state);' +
          'CREATE TABLE ledger_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;' +
          'CREATE TRIGGER ledger_event_no_update BEFORE UPDATE ON ledger_events BEGIN SELECT RAISE(ABORT,\'LEDGER_APPEND_ONLY\'); END;' +
          'CREATE TRIGGER ledger_event_no_delete BEFORE DELETE ON ledger_events BEGIN SELECT RAISE(ABORT,\'LEDGER_APPEND_ONLY\'); END;' +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';'
        );
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_LEDGER_SCHEMA');
      const meta = db.prepare('SELECT scope FROM ledger_meta WHERE id=1').get();
      if (!meta || meta.scope !== JSON.stringify(owner)) deny('LEDGER_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('LEDGER_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM ledger_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_LEDGER_CLOCK');
    db.prepare('UPDATE ledger_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM ledger_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM ledger_events').get().s) + 1;
    const entryHash = sha(['mandate-ledger-v1', seq, t, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO ledger_events(seq,at,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?)').run(seq, t, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE ledger_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  function nextFence() {
    db.prepare('UPDATE ledger_meta SET fence=fence+1 WHERE id=1').run();
    return db.prepare('SELECT fence FROM ledger_meta WHERE id=1').get().fence;
  }

  function grantView(row) {
    if (!row) return null;
    return {
      mandateId: row.mandate_id,
      slot: row.slot,
      hostId: row.host_id,
      fence: row.fence,
      state: row.state,
      grantedAt: row.granted_at,
      expiresAt: row.expires_at
    };
  }

  function actionView(row) {
    if (!row) return null;
    return {
      schema: MANDATE_LEDGER_ACTION_SCHEMA,
      actionKey: row.action_key,
      mandateId: row.mandate_id,
      kind: row.kind,
      target: row.target,
      hostId: row.host_id,
      fence: row.fence,
      state: row.state,
      reservedAt: row.reserved_at,
      settledAt: row.settled_at ?? null,
      resultHash: row.result_hash ?? null
    };
  }

  // Register a host.
  //
  // The host id is a label the caller supplies. It is not an authenticated
  // principal, and the ledger says so: a host that can name itself can
  // claim a slot, and what stops two claimants is the exclusivity of the
  // slot, not the honesty of the name.
  function registerHost(request) {
    if (!exact(request, ['hostId'])) deny('INVALID_HOST_REQUEST');
    if (!label(request.hostId)) deny('INVALID_HOST_REQUEST');
    return tx(() => {
      const t = now();
      const existing = db.prepare('SELECT * FROM hosts WHERE host_id=?').get(request.hostId);
      if (existing) {
        if (existing.state === 'retired') deny('HOST_RETIRED');
        db.prepare('UPDATE hosts SET last_seen_at=? WHERE host_id=?').run(t, request.hostId);
        appendEvent('host.seen', { hostId: request.hostId });
        return { hostId: request.hostId, state: existing.state, registeredAt: existing.registered_at, lastSeenAt: t };
      }
      db.prepare('INSERT INTO hosts(host_id,actor,tenant,state,registered_at,last_seen_at) VALUES(?,?,?,?,?,?)')
        .run(request.hostId, owner.actor, owner.tenant, 'registered', t, t);
      appendEvent('host.registered', { hostId: request.hostId });
      return { hostId: request.hostId, state: 'registered', registeredAt: t, lastSeenAt: t };
    });
  }

  function retireHost(hostId) {
    if (!label(hostId)) deny('INVALID_HOST_REQUEST');
    return tx(() => {
      const row = db.prepare('SELECT * FROM hosts WHERE host_id=?').get(hostId);
      if (!row) deny('HOST_UNKNOWN');
      db.prepare("UPDATE hosts SET state='retired' WHERE host_id=?").run(hostId);
      appendEvent('host.retired', { hostId });
      return { hostId, state: 'retired' };
    });
  }

  function hosts() {
    return db.prepare('SELECT * FROM hosts ORDER BY registered_at').all()
      .map(r => ({ hostId: r.host_id, state: r.state, registeredAt: r.registered_at, lastSeenAt: r.last_seen_at }));
  }

  // Install a mandate.
  //
  // The manifest hash is recorded so that the ledger's record of a mandate
  // is tied to the exact manifest a human approved. The ledger does not
  // enforce the mandate's bounds: it arbitrates who may run the mandate, and
  // the bounds are the supervisor's.
  function installMandate(request) {
    if (!exact(request, ['mandateId', 'manifestHash', 'level', 'maxSlots', 'expiresAt'])) deny('INVALID_MANDATE_REQUEST');
    if (!label(request.mandateId)) deny('INVALID_MANDATE_REQUEST');
    if (!/^[0-9a-f]{64}$/.test(request.manifestHash)) deny('INVALID_MANDATE_REQUEST');
    if (!integer(request.level, 4, 5)) deny('INVALID_MANDATE_REQUEST');
    if (!integer(request.maxSlots, 1, Math.min(maxSlots, MAX_SLOTS))) deny('INVALID_MANDATE_REQUEST');
    if (!integer(request.expiresAt, 0, Number.MAX_SAFE_INTEGER - 3600000)) deny('INVALID_MANDATE_REQUEST');
    return tx(() => {
      const t = now();
      const existing = db.prepare('SELECT * FROM mandates WHERE mandate_id=?').get(request.mandateId);
      if (existing) {
        if (existing.manifest_hash !== request.manifestHash) deny('MANDATE_CONFLICT');
        return { mandateId: existing.mandate_id, manifestHash: existing.manifest_hash, level: existing.level, maxSlots: existing.max_slots, state: existing.state, installedAt: existing.installed_at, expiresAt: existing.expires_at };
      }
      db.prepare('INSERT INTO mandates(mandate_id,manifest_hash,level,max_slots,state,installed_at,expires_at) VALUES(?,?,?,?,?,?,?)')
        .run(request.mandateId, request.manifestHash, request.level, request.maxSlots, 'installed', t, request.expiresAt);
      appendEvent('mandate.installed', { mandateId: request.mandateId, manifestHash: request.manifestHash, level: request.level, maxSlots: request.maxSlots });
      return { mandateId: request.mandateId, manifestHash: request.manifestHash, level: request.level, maxSlots: request.maxSlots, state: 'installed', installedAt: t, expiresAt: request.expiresAt };
    });
  }

  function retireMandate(mandateId) {
    if (!label(mandateId)) deny('INVALID_MANDATE_REQUEST');
    return tx(() => {
      const row = db.prepare('SELECT * FROM mandates WHERE mandate_id=?').get(mandateId);
      if (!row) deny('MANDATE_UNKNOWN');
      db.prepare("UPDATE mandates SET state='retired' WHERE mandate_id=?").run(mandateId);
      appendEvent('mandate.retired', { mandateId });
      return { mandateId, state: 'retired' };
    });
  }

  function mandates() {
    return db.prepare('SELECT * FROM mandates ORDER BY installed_at').all()
      .map(r => ({ mandateId: r.mandate_id, manifestHash: r.manifest_hash, level: r.level, maxSlots: r.max_slots, state: r.state, installedAt: r.installed_at, expiresAt: r.expires_at }));
  }

  // Claim a slot in a mandate.
  //
  // The claim is exclusive. A slot that is held by a live host is never
  // handed to a second host, however many hosts ask, and every acquisition
  // takes a new fence.
  function claim(request) {
    if (!exact(request, ['mandateId', 'hostId', 'ttlMs'])) deny('INVALID_CLAIM_REQUEST');
    if (!label(request.mandateId) || !label(request.hostId)) deny('INVALID_CLAIM_REQUEST');
    if (!integer(request.ttlMs, 1000, 3600000)) deny('INVALID_CLAIM_REQUEST');
    return tx(() => {
      const t = now();
      const mandate = db.prepare('SELECT * FROM mandates WHERE mandate_id=?').get(request.mandateId);
      if (!mandate) deny('MANDATE_UNKNOWN');
      if (mandate.state !== 'installed') deny('MANDATE_RETIRED');
      if (mandate.expires_at <= t) deny('MANDATE_EXPIRED');
      const host = db.prepare('SELECT * FROM hosts WHERE host_id=?').get(request.hostId);
      if (!host) deny('HOST_UNKNOWN');
      if (host.state !== 'registered') deny('HOST_RETIRED');

      // Expiry is explicit. A grant that ran out is released here, by a
      // recorded function, and the release is an event on the chain.
      const expired = db.prepare("SELECT * FROM grants WHERE mandate_id=? AND state='held' AND expires_at<=?").all(request.mandateId, t);
      for (const row of expired) {
        db.prepare("UPDATE grants SET state='released',updated_at=? WHERE mandate_id=? AND slot=?").run(t, row.mandate_id, row.slot);
        appendEvent('grant.expired', { mandateId: row.mandate_id, slot: row.slot, hostId: row.host_id, fence: row.fence });
      }

      const held = db.prepare("SELECT * FROM grants WHERE mandate_id=? AND state='held'").all(request.mandateId);
      const free = [];
      for (let slot = 0; slot < mandate.max_slots; slot++) {
        if (!held.some(g => g.slot === slot)) free.push(slot);
      }
      if (free.length === 0) deny('MANDATE_SLOTS_EXHAUSTED');
      const slot = free[0];
      const fence = nextFence();
      // The slot row is reused rather than duplicated: the slot is the
      // mandate's unit of exclusivity, and one row per slot keeps the
      // current holder unambiguous.
      const existingSlot = db.prepare('SELECT slot FROM grants WHERE mandate_id=? AND slot=?').get(request.mandateId, slot);
      if (existingSlot) {
        db.prepare('UPDATE grants SET host_id=?,fence=?,state=\'held\',granted_at=?,expires_at=?,updated_at=? WHERE mandate_id=? AND slot=?')
          .run(request.hostId, fence, t, t + request.ttlMs, t, request.mandateId, slot);
      } else {
        db.prepare('INSERT INTO grants(mandate_id,slot,host_id,fence,state,granted_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(request.mandateId, slot, request.hostId, fence, 'held', t, t + request.ttlMs, t);
      }
      appendEvent('grant.acquired', { mandateId: request.mandateId, slot, hostId: request.hostId, fence, expiresAt: t + request.ttlMs });
      return grantView(db.prepare('SELECT * FROM grants WHERE mandate_id=? AND slot=?').get(request.mandateId, slot));
    });
  }

  // Renew a grant.
  //
  // The fence is checked, so a host that was paused past its grant cannot
  // renew it. It is not warned; it is refused.
  function renew(request) {
    if (!exact(request, ['mandateId', 'hostId', 'fence', 'ttlMs'])) deny('INVALID_RENEW_REQUEST');
    if (!label(request.mandateId) || !label(request.hostId)) deny('INVALID_RENEW_REQUEST');
    if (!integer(request.fence, 1, Number.MAX_SAFE_INTEGER) || !integer(request.ttlMs, 1000, 3600000)) deny('INVALID_RENEW_REQUEST');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM grants WHERE mandate_id=? AND host_id=? AND state=\'held\'').get(request.mandateId, request.hostId);
      if (!row) deny('GRANT_DENIED');
      if (row.fence !== request.fence) deny('FENCE_STALE');
      if (row.expires_at <= t) {
        db.prepare("UPDATE grants SET state='released',updated_at=? WHERE mandate_id=? AND slot=?").run(t, row.mandate_id, row.slot);
        appendEvent('grant.expired', { mandateId: row.mandate_id, slot: row.slot, hostId: row.host_id, fence: row.fence });
        deny('GRANT_EXPIRED');
      }
      db.prepare('UPDATE grants SET expires_at=?,updated_at=? WHERE mandate_id=? AND slot=?').run(t + request.ttlMs, t, request.mandateId, row.slot);
      appendEvent('grant.renewed', { mandateId: row.mandate_id, slot: row.slot, hostId: row.host_id, fence: row.fence, expiresAt: t + request.ttlMs });
      return grantView(db.prepare('SELECT * FROM grants WHERE mandate_id=? AND slot=?').get(request.mandateId, row.slot));
    });
  }

  // Release a grant.
  function release(request) {
    if (!exact(request, ['mandateId', 'hostId', 'fence'])) deny('INVALID_RELEASE_REQUEST');
    if (!label(request.mandateId) || !label(request.hostId)) deny('INVALID_RELEASE_REQUEST');
    if (!integer(request.fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_RELEASE_REQUEST');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM grants WHERE mandate_id=? AND host_id=? AND state=\'held\'').get(request.mandateId, request.hostId);
      if (!row) deny('GRANT_DENIED');
      if (row.fence !== request.fence) deny('FENCE_STALE');
      db.prepare("UPDATE grants SET state='released',updated_at=? WHERE mandate_id=? AND slot=?").run(t, request.mandateId, row.slot);
      appendEvent('grant.released', { mandateId: row.mandate_id, slot: row.slot, hostId: row.host_id, fence: row.fence });
      return grantView(db.prepare('SELECT * FROM grants WHERE mandate_id=? AND slot=?').get(request.mandateId, row.slot));
    });
  }

  function grants(mandateId) {
    if (mandateId === undefined) {
      return db.prepare('SELECT * FROM grants ORDER BY mandate_id,slot').all().map(grantView);
    }
    if (!label(mandateId)) deny('INVALID_MANDATE_REQUEST');
    return db.prepare('SELECT * FROM grants WHERE mandate_id=? ORDER BY slot').all(mandateId).map(grantView);
  }

  // Reserve an action.
  //
  // The reservation happens before the action runs, and the key is derived
  // from the mandate, the kind, the target and the body. Two hosts that
  // would do the same action cannot both do it: the second host is refused
  // with the key of the first, so the answer is the same on every host.
  function reserveAction(request) {
    if (!exact(request, ['mandateId', 'hostId', 'fence', 'kind', 'target', 'bodyHash'])) deny('INVALID_ACTION_REQUEST');
    if (!label(request.mandateId) || !label(request.hostId)) deny('INVALID_ACTION_REQUEST');
    if (!integer(request.fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_ACTION_REQUEST');
    if (!MANDATE_ACTION_KINDS.includes(request.kind)) deny('INVALID_ACTION_REQUEST');
    if (typeof request.target !== 'string' || request.target.length < 1 || request.target.length > 200 || request.target.includes('\0')) deny('INVALID_ACTION_REQUEST');
    if (!/^[0-9a-f]{64}$/.test(request.bodyHash)) deny('INVALID_ACTION_REQUEST');
    return tx(() => {
      const t = now();
      const grant = db.prepare('SELECT * FROM grants WHERE mandate_id=? AND host_id=? AND state=\'held\'').get(request.mandateId, request.hostId);
      if (!grant) deny('GRANT_DENIED');
      if (grant.fence !== request.fence) deny('FENCE_STALE');
      if (grant.expires_at <= t) deny('GRANT_EXPIRED');
      const actionKey = deriveMandateActionKey({ mandateId: request.mandateId, kind: request.kind, target: request.target, bodyHash: request.bodyHash });
      const existing = db.prepare('SELECT * FROM actions WHERE action_key=?').get(actionKey);
      if (existing) {
        // The action is already reserved. Whether it ran is not known here,
        // and it is not guessed: the second claim is refused and the first
        // reservation stands.
        appendEvent('action.duplicate', { actionKey, mandateId: request.mandateId, kind: request.kind, target: request.target, heldBy: existing.host_id, state: existing.state });
        return { reserved: false, reason: 'DUPLICATE_ACTION', action: actionView(existing) };
      }
      db.prepare('INSERT INTO actions(action_key,mandate_id,kind,target,host_id,fence,state,reserved_at,settled_at,result_hash) VALUES(?,?,?,?,?,?,?,?,NULL,NULL)')
        .run(actionKey, request.mandateId, request.kind, request.target, request.hostId, request.fence, 'reserved', t);
      appendEvent('action.reserved', { actionKey, mandateId: request.mandateId, kind: request.kind, target: request.target, hostId: request.hostId, fence: request.fence });
      return { reserved: true, reason: null, action: actionView(db.prepare('SELECT * FROM actions WHERE action_key=?').get(actionKey)) };
    });
  }

  // Settle a reserved action with its result.
  function settleAction(request) {
    if (!exact(request, ['actionKey', 'hostId', 'fence', 'resultHash'])) deny('INVALID_ACTION_REQUEST');
    if (!/^[0-9a-f]{64}$/.test(request.actionKey) || !label(request.hostId)) deny('INVALID_ACTION_REQUEST');
    if (!integer(request.fence, 1, Number.MAX_SAFE_INTEGER) || !/^[0-9a-f]{64}$/.test(request.resultHash)) deny('INVALID_ACTION_REQUEST');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM actions WHERE action_key=?').get(request.actionKey);
      if (!row) deny('ACTION_UNKNOWN');
      if (row.host_id !== request.hostId) deny('ACTION_DENIED');
      if (row.state !== 'reserved') deny('ACTION_NOT_RESERVED');
      if (row.fence !== request.fence) deny('FENCE_STALE');
      db.prepare("UPDATE actions SET state='settled',settled_at=?,result_hash=? WHERE action_key=?").run(t, request.resultHash, request.actionKey);
      appendEvent('action.settled', { actionKey: request.actionKey, mandateId: row.mandate_id, hostId: request.host_id, fence: row.fence, resultHash: request.resultHash });
      return actionView(db.prepare('SELECT * FROM actions WHERE action_key=?').get(request.actionKey));
    });
  }

  // Resolve an action that was never settled.
  //
  // The reservation may or may not have taken effect. The system does not
  // guess and does not re-run it: a human decides, and the decision is
  // recorded on the chain.
  function resolveAction(request) {
    if (!exact(request, ['actionKey', 'decision', 'resolutionHash'])) deny('INVALID_ACTION_REQUEST');
    if (!/^[0-9a-f]{64}$/.test(request.actionKey) || !/^[0-9a-f]{64}$/.test(request.resolutionHash)) deny('INVALID_ACTION_REQUEST');
    if (!['settled', 'abandoned'].includes(request.decision)) deny('INVALID_ACTION_REQUEST');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM actions WHERE action_key=?').get(request.actionKey);
      if (!row) deny('ACTION_UNKNOWN');
      if (row.state !== 'reserved') deny('ACTION_NOT_RESERVED');
      db.prepare("UPDATE actions SET state=?,settled_at=?,result_hash=? WHERE action_key=?").run(request.decision, t, request.resolutionHash, request.actionKey);
      appendEvent('action.resolved', { actionKey: request.actionKey, mandateId: row.mandate_id, decision: request.decision, resolutionHash: request.resolutionHash });
      return actionView(db.prepare('SELECT * FROM actions WHERE action_key=?').get(request.actionKey));
    });
  }

  function actions(mandateId) {
    if (mandateId === undefined) {
      return db.prepare('SELECT * FROM actions ORDER BY reserved_at').all().map(actionView);
    }
    if (!label(mandateId)) deny('INVALID_MANDATE_REQUEST');
    return db.prepare('SELECT * FROM actions WHERE mandate_id=? ORDER BY reserved_at').all(mandateId).map(actionView);
  }

  // Release every grant that has run out.
  //
  // This is the safe unattended resume: a host that died leaves a grant
  // behind, the grant expires, and another host may take the slot over with
  // a higher fence. The dead host, if it comes back, is fenced out.
  function reap() {
    return tx(() => {
      const t = now();
      const expired = db.prepare("SELECT * FROM grants WHERE state='held' AND expires_at<=?").all(t);
      for (const row of expired) {
        db.prepare("UPDATE grants SET state='released',updated_at=? WHERE mandate_id=? AND slot=?").run(t, row.mandate_id, row.slot);
        appendEvent('grant.expired', { mandateId: row.mandate_id, slot: row.slot, hostId: row.host_id, fence: row.fence });
      }
      return { released: expired.length };
    });
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_LEDGER_LIMIT');
    return db.prepare('SELECT seq,at,kind,detail,entry_hash,prev_hash FROM ledger_events ORDER BY seq DESC LIMIT ?').all(limit)
      .map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  // Recompute the chain. Verification fails closed at the first break.
  function verify() {
    const rows = db.prepare('SELECT * FROM ledger_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['mandate-ledger-v1', r.seq, r.at, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM ledger_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({
    schema: MANDATE_LEDGER_SCHEMA,
    registerHost,
    retireHost,
    hosts,
    installMandate,
    retireMandate,
    mandates,
    claim,
    renew,
    release,
    grants,
    reserveAction,
    settleAction,
    resolveAction,
    actions,
    reap,
    events,
    verify,
    close
  });
}
