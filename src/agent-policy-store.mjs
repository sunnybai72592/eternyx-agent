import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { createSentinel } from './sentinel.mjs';
import { normalizeAgentPolicy, AGENT_POLICY_SCHEMA } from './agent-policy.mjs';
import { toolInputValid } from './core.mjs';

// The durable agent policy store.
//
// `src/agent-policy.mjs` turns one reviewed budget into many authorized tool
// calls, but it lives in the process. Restart the process and the call
// counter starts at zero, so the same approved policy could be spent again
// and again by restarting. That is not a budget; it is a suggestion.
//
// This module is the same policy contract with the budget written down. The
// policy is installed once, approved once with the exact typed confirmation,
// and every authorized call increments a counter inside one transaction
// before the call is returned to the agent loop. A crash after the increment
// spends the budget, which is the conservative direction: a call that may
// have happened is never given back.
//
// What is durable here:
//
//   1. The installed policy and its derived review hash.
//   2. The approval, the expiry window (set at approval, not at first use)
//      and the call and grant counters.
//   3. A hash-chained, append-only event log, so the whole history of a
//      policy can be recomputed and checked.
//
// What is still in-process: the one-use sentinel grant. A grant is bound to
// a single call and is consumed before the tool runs; it is not a secret to
// persist, and persisting it would create a reusable artifact. The durable
// counter is what stops the budget from being replayed.
const APP = 1163152801, SCHEMA = 2, GENESIS = '0'.repeat(64), MAX_POLICIES = 64;

const deny = code => { throw new Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');
const hash = v => sha(JSON.stringify(v));

const POLICY_STATES = Object.freeze(['installed', 'active', 'revoked', 'expired', 'completed']);

export const AGENT_POLICY_STORE_SCHEMA = 'eternyx-agent-policy-store-v1';

export function openAgentPolicyStore(path, { mode = 'locked', scope, clock = Date.now, costLedger = null } = {}) {
  if (mode !== 'local-rehearsal') deny('POLICY_STORE_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_POLICY_STORE_CONFIG');
  if (costLedger !== null && (typeof costLedger.openMission !== 'function' || typeof costLedger.reserve !== 'function' ||
      typeof costLedger.charge !== 'function' || typeof costLedger.closeMission !== 'function')) deny('INVALID_COST_LEDGER_BINDING');
  if (!exact(scope, ['actor', 'tenant']) || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_POLICY_STORE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_POLICY_STORE_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_POLICY_STORE_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('POLICY_STORE_CLOSED'); };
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
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_POLICY_STORE_DATABASE');
        db.exec(
          "CREATE TABLE policy_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO policy_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          'CREATE TABLE policies(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,' +
          "state TEXT NOT NULL CHECK(state IN ('installed','active','revoked','expired','completed'))," +
          'installed_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,calls INTEGER NOT NULL DEFAULT 0,grants INTEGER NOT NULL DEFAULT 0,' +
          'cost_micro INTEGER NOT NULL DEFAULT 0) STRICT;' +
          'CREATE INDEX policy_state ON policies(state,installed_at);' +
          'CREATE TABLE policy_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,policy_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;' +
          "CREATE TRIGGER policy_event_no_update BEFORE UPDATE ON policy_events BEGIN SELECT RAISE(ABORT,'POLICY_STORE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER policy_event_no_delete BEFORE DELETE ON policy_events BEGIN SELECT RAISE(ABORT,'POLICY_STORE_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';'
        );
      } else if (app === APP && version === 1) {
        // v1 → v2 adds the money dimension. The call budget and the expiry
        // are untouched; an existing policy simply starts with zero cost spent
        // and its reviewed cost bounds come from its own manifest.
        db.exec('ALTER TABLE policies ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_POLICY_STORE_SCHEMA');
      const meta = db.prepare('SELECT scope FROM policy_meta WHERE id=1').get();
      if (!meta || meta.scope !== JSON.stringify(owner)) deny('POLICY_STORE_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('POLICY_STORE_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  const sentinel = createSentinel({ clock });
  const sentinelScope = { actor: owner.actor, tenant: owner.tenant, resource: 'local-compute' };

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM policy_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_POLICY_STORE_CLOCK');
    db.prepare('UPDATE policy_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(policyId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM policy_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM policy_events').get().s) + 1;
    const entryHash = sha(['agent-policy-store-v1', seq, t, policyId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO policy_events(seq,at,policy_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)')
      .run(seq, t, policyId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE policy_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  // The cost-ledger binding. When a cost ledger is supplied and the policy is
  // priced, the policy's money ceiling is opened and reserved in the ledger at
  // approval, every authorized call is charged there, and the mission is
  // closed (settling the spend and releasing the remainder) at completion or
  // revocation. The store's own `cost_micro` counter and the ledger therefore
  // agree, and the ledger is the authoritative, audited record of the spend.
  const missionIdFor = id => 'agent-policy-' + id;
  function bindCostMission(row) {
    if (costLedger === null) return;
    const policy = JSON.parse(row.manifest).policy;
    if (!(policy.costPerCallMicro > 0)) return;
    const missionId = missionIdFor(row.id);
    costLedger.openMission(owner, missionId, policy.maxCostMicro);
    costLedger.reserve(owner, missionId, policy.maxCostMicro);
  }
  function chargeCostMission(row, policy) {
    if (costLedger === null || !(policy.costPerCallMicro > 0)) return;
    costLedger.charge(owner, missionIdFor(row.id), policy.costPerCallMicro);
  }
  // Each call is charged in the ledger as it happens, so the spend is already
  // recorded there. Closing the mission therefore settles nothing new (0) and
  // releases whatever reservation is left, which is exactly the unspent part
  // of the money ceiling.
  function settleCostMission(id, policy) {
    if (costLedger === null || !(policy.costPerCallMicro > 0)) return;
    try { costLedger.closeMission(owner, missionIdFor(id), 0); }
    catch (e) { if (!/MISSION_NOT_OPEN/.test(e instanceof Error ? e.message : '')) throw e; }
  }

  function view(row) {
    if (!row) return null;
    const manifest = JSON.parse(row.manifest);
    const policy = manifest.policy;
    return {
      id: row.id,
      policyId: policy.policyId,
      objective: policy.objective,
      authorizedTools: Object.freeze([...policy.authorizedTools]),
      maxCalls: policy.maxCalls,
      maxDurationMs: policy.maxDurationMs,
      costPerCallMicro: policy.costPerCallMicro ?? 0,
      maxCostMicro: policy.maxCostMicro ?? 0,
      state: row.state,
      reviewHash: row.review_hash,
      installedAt: row.installed_at,
      expiresAt: row.expires_at,
      calls: row.calls,
      grants: row.grants,
      costMicro: row.cost_micro ?? 0,
      remaining: Math.max(0, policy.maxCalls - row.calls),
      costRemainingMicro: Math.max(0, (policy.maxCostMicro ?? 0) - (row.cost_micro ?? 0))
    };
  }

  // A policy whose window has closed is expired, and that is written down
  // rather than inferred at read time, so the event chain records it once.
  function settleExpiry() {
    const t = clock();
    if (!Number.isSafeInteger(t) || t < 0) return;
    const row = db.prepare("SELECT * FROM policies WHERE state='active'").get();
    if (row && row.expires_at <= t) {
      db.prepare("UPDATE policies SET state='expired' WHERE id=?").run(row.id);
      appendEvent(row.id, 'expired', { reason: 'AGENT_POLICY_EXPIRED' });
      settleCostMission(row.id, JSON.parse(row.manifest).policy);
    }
  }

  // Install a policy. It is inert: nothing may run until it is approved.
  function install(request) {
    if (!exact(request, ['policy'])) deny('INVALID_POLICY_INSTALL');
    const policy = normalizeAgentPolicy(request.policy);
    return tx(() => {
      const t = now();
      if (db.prepare('SELECT count(*) AS n FROM policies').get().n >= MAX_POLICIES) deny('POLICY_STORE_CAPACITY');
      const id = randomUUID();
      // The review hash describes the policy itself, not the moment it was
      // installed, so the hash printed by `policy:agent review` is the same
      // hash the store approves. The install body is stored for the record.
      const body = { schema: AGENT_POLICY_SCHEMA, scope: owner, policy, installedAt: t };
      const reviewHash = hash({ schema: AGENT_POLICY_SCHEMA, policy });
      db.prepare('INSERT INTO policies(id,actor,tenant,manifest,review_hash,state,installed_at,expires_at,calls,grants) VALUES(?,?,?,?,?,?,?,?,0,0)')
        .run(id, owner.actor, owner.tenant, JSON.stringify(body), reviewHash, 'installed', t, t + policy.maxDurationMs);
      appendEvent(id, 'installed', { policyId: policy.policyId, reviewHash, maxCalls: policy.maxCalls, maxDurationMs: policy.maxDurationMs, costPerCallMicro: policy.costPerCallMicro, maxCostMicro: policy.maxCostMicro });
      return view(db.prepare('SELECT * FROM policies WHERE id=?').get(id));
    });
  }

  // Approve a policy. The one human decision, made once, with the exact
  // typed confirmation bound to the derived review hash.
  function approve(request) {
    if (!exact(request, ['id', 'reviewHash', 'confirmation'])) deny('INVALID_POLICY_APPROVAL');
    const approved = tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM policies WHERE id=?').get(request.id);
      if (!row) deny('POLICY_STORE_UNKNOWN_POLICY');
      if (row.state !== 'installed') deny('POLICY_STORE_POLICY_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'APPROVE ' + row.review_hash) deny('AGENT_POLICY_APPROVAL_REQUIRED');
      const body = JSON.parse(row.manifest);
      if (hash({ schema: AGENT_POLICY_SCHEMA, policy: body.policy }) !== row.review_hash) deny('POLICY_STORE_INTEGRITY');
      // One active policy at a time, for the same reason the supervisor
      // allows one mandate: two budgets running at once each look bounded
      // while the host carries both.
      if (db.prepare("SELECT count(*) AS n FROM policies WHERE state='active'").get().n > 0) deny('AGENT_POLICY_ALREADY_ACTIVE');
      // The window starts at approval, not at installation, so an approval
      // that sat in review does not silently shorten the run.
      db.prepare("UPDATE policies SET state='active',expires_at=? WHERE id=?").run(t + body.policy.maxDurationMs, row.id);
      appendEvent(row.id, 'approved', { reviewHash: row.review_hash, expiresAt: t + body.policy.maxDurationMs });
      return db.prepare('SELECT * FROM policies WHERE id=?').get(row.id);
    });
    // Bind the money ceiling in the ledger after the approval is committed.
    // If the ledger refuses (already open, insufficient capacity), revert the
    // approval so the policy is not active with an unbound budget.
    try { bindCostMission(approved); }
    catch (e) {
      tx(() => {
        db.prepare("UPDATE policies SET state='installed' WHERE id=?").run(approved.id);
        appendEvent(approved.id, 'approval_reverted', { reason: e instanceof Error ? e.message : 'COST_BINDING_FAILED' });
      });
      throw e;
    }
    return view(approved);
  }

  function active() {
    settleExpiry();
    const row = db.prepare("SELECT * FROM policies WHERE state='active' ORDER BY installed_at DESC LIMIT 1").get();
    return view(row);
  }

  function inspect(id) {
    settleExpiry();
    const row = db.prepare('SELECT * FROM policies WHERE id=?').get(id);
    if (!row) deny('POLICY_STORE_UNKNOWN_POLICY');
    return view(row);
  }

  function list() {
    settleExpiry();
    return db.prepare('SELECT * FROM policies ORDER BY installed_at').all().map(view);
  }

  function revoke(id) {
    const revoked = tx(() => {
      const row = db.prepare('SELECT * FROM policies WHERE id=?').get(id);
      if (!row) deny('POLICY_STORE_UNKNOWN_POLICY');
      if (row.state === 'revoked') return { row, changed: false };
      if (row.state !== 'active' && row.state !== 'installed') deny('POLICY_STORE_POLICY_INACTIVE');
      db.prepare("UPDATE policies SET state='revoked' WHERE id=?").run(id);
      appendEvent(id, 'revoked', { reason: 'OPERATOR_REVOCATION' });
      return { row: db.prepare('SELECT * FROM policies WHERE id=?').get(id), changed: true };
    });
    // A revoked priced policy settles its ledger mission: the spend so far is
    // recorded and the rest of the reservation is released.
    if (revoked.changed) {
      const policy = JSON.parse(revoked.row.manifest).policy;
      settleCostMission(revoked.row.id, policy);
    }
    return view(revoked.row);
  }

  function status() {
    const current = active();
    return Object.freeze({
      active: current,
      policies: list(),
      state: current ? current.state : 'idle'
    });
  }

  // Authorize one model-proposed call against the durable budget.
  //
  // The order is the safety argument: validate, check the policy, consume a
  // one-use grant, then spend the budget in a transaction. If the process
  // dies anywhere after the grant is consumed, the call is counted and the
  // grant cannot be reused. A denial spends nothing.
  function authorize(call) {
    if (!call || !exact(call, ['id', 'name', 'arguments'])) deny('INVALID_TOOL_CALL');
    if (!label(call.id) || typeof call.name !== 'string') deny('INVALID_TOOL_CALL');
    const denied = reason => Object.freeze({ decision: 'denied', reason, callId: call.id, tool: call.name });

    const current = active();
    if (!current) {
      // A policy that finished its budget is completed rather than active.
      // Report that distinctly so the model and operator know the difference
      // between "the budget ran out" and "nothing was approved", and which
      // budget it was.
      const completed = db.prepare("SELECT * FROM policies WHERE state='completed' ORDER BY installed_at DESC LIMIT 1").get();
      if (completed) {
        const manifest = JSON.parse(completed.manifest).policy;
        const priced = (manifest.costPerCallMicro ?? 0) > 0;
        const costOut = priced && (completed.cost_micro ?? 0) + manifest.costPerCallMicro > (manifest.maxCostMicro ?? 0);
        return denied(costOut ? 'AGENT_POLICY_COST_BUDGET_EXHAUSTED' : 'AGENT_POLICY_CALL_BUDGET_EXHAUSTED');
      }
      return denied('AGENT_POLICY_NO_ACTIVE_POLICY');
    }
    if (!current.authorizedTools.includes(call.name)) return denied('AGENT_POLICY_TOOL_DENIED');
    if (!toolInputValid(call.name, call.arguments)) return denied('INVALID_TOOL_INPUT');
    if (current.calls >= current.maxCalls) return denied('AGENT_POLICY_CALL_BUDGET_EXHAUSTED');
    // A priced policy has a money ceiling beside its call ceiling. Both are
    // checked before a grant so a call that would overspend is never
    // authorized and never consumes a grant.
    const priced = current.costPerCallMicro > 0;
    if (priced && current.costMicro + current.costPerCallMicro > current.maxCostMicro) {
      return denied('AGENT_POLICY_COST_BUDGET_EXHAUSTED');
    }

    const mission = {
      objective: current.objective,
      tasks: [{ id: call.id, tool: call.name, input: call.arguments }]
    };
    let grant;
    try { grant = sentinel.approve(sentinelScope, mission, 60000); }
    catch (e) { return denied(e instanceof Error ? e.message : 'AUTHORIZATION_FAILED'); }
    let authorization;
    try { authorization = sentinel.consume(sentinelScope, grant.grantId, mission); }
    catch (e) { return denied(e instanceof Error ? e.message : 'AUTHORIZATION_FAILED'); }

    // Charge the money in the authoritative ledger before the counter is
    // spent. If the ledger refuses, the call is denied and the counter is
    // untouched: the run does less work than approved, never more.
    if (priced) {
      try { chargeCostMission({ id: current.id }, current); }
      catch (e) { return denied(e instanceof Error ? e.message : 'COST_LEDGER_UNAVAILABLE'); }
    }

    // Spend the budget after the grant is consumed. A failure here means the
    // grant is gone and the budget is not spent, which can only make the run
    // do less work than approved.
    let finalState = 'active';
    let finalCost = 0;
    try {
      tx(() => {
        const row = db.prepare('SELECT * FROM policies WHERE id=?').get(current.id);
        if (!row || row.state !== 'active') deny('AGENT_POLICY_NO_ACTIVE_POLICY');
        if (row.calls >= current.maxCalls) deny('AGENT_POLICY_CALL_BUDGET_EXHAUSTED');
        if (priced && row.cost_micro + current.costPerCallMicro > current.maxCostMicro) deny('AGENT_POLICY_COST_BUDGET_EXHAUSTED');
        const calls = row.calls + 1;
        const costMicro = row.cost_micro + current.costPerCallMicro;
        const callsLeft = current.maxCalls - calls;
        const costLeft = current.maxCostMicro - costMicro;
        const state = calls >= current.maxCalls || (priced && costLeft < current.costPerCallMicro) ? 'completed' : 'active';
        finalState = state;
        finalCost = costMicro;
        db.prepare('UPDATE policies SET calls=?,grants=grants+1,cost_micro=?,state=? WHERE id=?').run(calls, costMicro, state, current.id);
        appendEvent(current.id, 'call', { tool: call.name, callId: call.id, calls, remaining: Math.max(0, callsLeft), costMicro, costRemainingMicro: Math.max(0, costLeft) });
        if (state === 'completed') appendEvent(current.id, 'completed', { reason: calls >= current.maxCalls ? 'CALL_BUDGET_EXHAUSTED' : 'COST_BUDGET_EXHAUSTED' });
      });
    } catch (e) {
      return denied(e instanceof Error ? e.message : 'POLICY_STORE_UNAVAILABLE');
    }
    // A policy that just completed has spent its last call; settle the ledger
    // mission so the unused reservation is released and the spend recorded.
    if (finalState === 'completed') settleCostMission(current.id, current);

    return Object.freeze({
      decision: 'approved',
      callId: call.id,
      tool: call.name,
      arguments: call.arguments,
      grantId: authorization.grantId,
      expiresAt: grant.expiresAt
    });
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_POLICY_STORE_LIMIT');
    return db.prepare('SELECT seq,at,policy_id,kind,detail,entry_hash,prev_hash FROM policy_events ORDER BY seq DESC LIMIT ?')
      .all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  function verify() {
    const rows = db.prepare('SELECT * FROM policy_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['agent-policy-store-v1', r.seq, r.at, r.policy_id, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM policy_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  function close() { if (!closed) { db.close(); closed = true; } }

  return Object.freeze({ install, approve, active, inspect, list, revoke, status, authorize, events, verify, close, states: POLICY_STATES });
}
