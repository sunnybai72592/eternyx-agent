import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { LEVEL_LIMITS } from './principal.mjs';

// Continuous autonomy: L4 and L5 as behaviour, on the durable scheduler.
//
// L3 delegation exists. It submits a reviewed plan, waits for a human to
// approve that exact plan, and then runs it. The human is in the loop once
// per delegation, which is what makes L3 defensible and also what stops it
// from being continuous.
//
// L4 and L5 are different in kind, not in degree. They describe a system that
// acts without a human present: L4 a manager coordinating operations inside
// delegated limits, L5 an executive managing continuously under an approved
// mandate. The levels existed in src/principal.mjs as limits and gates, and
// the blueprint status said plainly that they were not implemented as
// behaviour. This module is that behaviour.
//
// The safety argument does not come from a human watching. It comes from
// three properties:
//
//   1. A mandate is installed once, reviewed once, and then runs unattended
//      inside fixed bounds: a level, a list of authorized tools, a number of
//      cycles, a number of executions and a wall-clock duration. Every bound
//      is checked before work is claimed, not after.
//
//   2. The mandate is bound to the principal that installed it and may never
//      exceed that principal's level or limits. A mandate cannot claim
//      production access at L4 or external transactions below L5, and the
//      principal's own limits decide that, not the mandate.
//
//   3. Ambiguity is never resolved by the supervisor. An interrupted run, a
//      lost claim or a dead-lettered item suspends the mandate and waits for
//      a human. Continuous autonomy is allowed to keep going; it is not
//      allowed to guess.
//
// The work itself is not invented here. The supervisor drives the durable
// scheduler, which already owns the fenced lease, the classified failure,
// the retry budget and the dead-letter ledger. The supervisor decides *when*
// to run and *within what bounds*; the scheduler owns *what happens to each
// item*.
const APP = 1163152766, SCHEMA = 2, MAX_MANDATES = 32;
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');
const GENESIS = '0'.repeat(64);

// The autonomy levels this supervisor can act at. L3 is delegation and lives
// in src/autonomy-runtime.mjs; below L3 an operator is in the loop for every
// action by definition.
export const CONTINUOUS_LEVELS = Object.freeze([4, 5]);

// The bounds a mandate may carry. Every one of them is checked before any
// work is claimed.
export const MANDATE_BOUNDS = Object.freeze({
  maxCycles: 1000,
  maxExecutions: 10000,
  maxDurationMs: 86400000,
  maxTools: 64,
  // How many times one mandate may be put back into unattended operation.
  // A mandate that keeps failing and keeps being resumed is a loop, and the
  // loop is closed here rather than by the patience of the operator.
  maxResumes: 3,
  // The money bound. An execution-count bound is not a money bound: one
  // execution can be expensive, and an unattended mandate that only counts
  // executions can spend without a ceiling. A priced mandate declares what one
  // execution costs and the most it may spend in total, both in integer
  // micro-USD (1 USD = 1,000,000).
  maxCostMicro: 1000000000,
  maxCostPerExecutionMicro: 1000000000
});

// The mandate states exactly what the supervisor may do unattended.
function normalizeMandate(mandate) {
  const base = ['mandateId', 'objective', 'level', 'authorizedTools', 'maxCycles', 'maxExecutions', 'maxDurationMs', 'productionAccess', 'externalTransactions'];
  const priced = mandate !== null && typeof mandate === 'object' && (Object.hasOwn(mandate, 'costPerExecutionMicro') || Object.hasOwn(mandate, 'maxCostMicro'));
  // The two cost keys are optional but must appear together, so a mandate is
  // never priced by half: a per-execution price with no ceiling, or a ceiling
  // with no price, would each describe a budget that cannot be enforced.
  if (priced ? !exact(mandate, [...base, 'costPerExecutionMicro', 'maxCostMicro']) : !exact(mandate, base)) deny('INVALID_MANDATE');
  if (!label(mandate.mandateId)) deny('INVALID_MANDATE');
  if (typeof mandate.objective !== 'string' || !mandate.objective.isWellFormed() || mandate.objective.includes('\0') || mandate.objective.length < 1 || mandate.objective.length > 2000) deny('INVALID_MANDATE');
  if (!CONTINUOUS_LEVELS.includes(mandate.level)) deny('INVALID_MANDATE_LEVEL');
  if (!Array.isArray(mandate.authorizedTools) || mandate.authorizedTools.length < 1 || mandate.authorizedTools.length > MANDATE_BOUNDS.maxTools) deny('INVALID_MANDATE');
  if (!mandate.authorizedTools.every(t => typeof t === 'string' && t.length > 0 && t.length <= 100 && t.isWellFormed())) deny('INVALID_MANDATE');
  if (new Set(mandate.authorizedTools).size !== mandate.authorizedTools.length) deny('INVALID_MANDATE');
  if (!integer(mandate.maxCycles, 1, MANDATE_BOUNDS.maxCycles)) deny('INVALID_MANDATE');
  if (!integer(mandate.maxExecutions, 1, MANDATE_BOUNDS.maxExecutions)) deny('INVALID_MANDATE');
  if (!integer(mandate.maxDurationMs, 1000, MANDATE_BOUNDS.maxDurationMs)) deny('INVALID_MANDATE');
  if (typeof mandate.productionAccess !== 'boolean' || typeof mandate.externalTransactions !== 'boolean') deny('INVALID_MANDATE');
  // A mandate may never claim more than its level permits. These are the same
  // two rules the mission contract already enforces.
  if (mandate.productionAccess && mandate.level < 4) deny('PRODUCTION_ACCESS_DENIED');
  if (mandate.externalTransactions && mandate.level < 5) deny('EXTERNAL_TRANSACTION_DENIED');
  const costPerExecutionMicro = priced ? mandate.costPerExecutionMicro : 0;
  const maxCostMicro = priced ? mandate.maxCostMicro : 0;
  // A mandate that declares the cost keys is priced: a zero price per
  // execution would describe a free mandate while looking priced, so the
  // price must be at least one micro-USD.
  if (priced && !integer(costPerExecutionMicro, 1, MANDATE_BOUNDS.maxCostPerExecutionMicro)) deny('INVALID_MANDATE_COST');
  if (!integer(maxCostMicro, 0, MANDATE_BOUNDS.maxCostMicro)) deny('INVALID_MANDATE_COST');
  // A priced mandate must carry a ceiling at least as large as one execution,
  // so it can never be approved with a ceiling it would exhaust before its
  // first execution.
  if (maxCostMicro < costPerExecutionMicro) deny('INVALID_MANDATE_COST');
  const normalized = {
    mandateId: mandate.mandateId,
    objective: mandate.objective,
    level: mandate.level,
    authorizedTools: [...mandate.authorizedTools].sort(),
    maxCycles: mandate.maxCycles,
    maxExecutions: mandate.maxExecutions,
    maxDurationMs: mandate.maxDurationMs,
    productionAccess: mandate.productionAccess,
    externalTransactions: mandate.externalTransactions
  };
  // The cost keys are written into the manifest only for a priced mandate, so
  // an unpriced mandate keeps exactly the shape and review hash it had before
  // the money dimension existed. Consumers that read the cost read it with a
  // zero default.
  if (priced) {
    normalized.costPerExecutionMicro = costPerExecutionMicro;
    normalized.maxCostMicro = maxCostMicro;
  }
  return normalized;
}

// The mandate may not exceed the principal that installed it. The mandate
// does not decide what the principal may do.
function checkAgainstPrincipal(mandate, principal) {
  if (!principal || typeof principal !== 'object') deny('INVALID_MANDATE_PRINCIPAL');
  if (!Number.isSafeInteger(principal.level)) deny('INVALID_MANDATE_PRINCIPAL');
  if (mandate.level > principal.level) deny('AUTONOMY_DENIED');
  const limits = principal.limits ?? LEVEL_LIMITS[mandate.level];
  if (!limits || typeof limits !== 'object') deny('INVALID_MANDATE_PRINCIPAL');
  if (mandate.productionAccess && !limits.productionAccess) deny('PRODUCTION_ACCESS_DENIED');
  if (mandate.externalTransactions && !limits.externalTransactions) deny('EXTERNAL_TRANSACTION_DENIED');
  if (mandate.maxExecutions > limits.maxParallelWorkers * mandate.maxCycles) {
    // The executions a mandate may perform are bounded by the parallelism
    // its level permits across the cycles it may run. A mandate that claims
    // more executions than its level could ever dispatch is a mandate that
    // was written to exceed its own authority.
    deny('PARALLEL_LIMIT_DENIED');
  }
  return true;
}

export function openAutonomySupervisor(path, { mode = 'locked', scope, clock = Date.now, costLedger = null } = {}) {
  if (mode !== 'local-rehearsal') deny('SUPERVISOR_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_SUPERVISOR_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_SUPERVISOR_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_SUPERVISOR_CLOCK');
  if (costLedger !== null && (typeof costLedger.openMission !== 'function' || typeof costLedger.reserve !== 'function' ||
      typeof costLedger.charge !== 'function' || typeof costLedger.closeMission !== 'function')) deny('INVALID_COST_LEDGER_BINDING');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_SUPERVISOR_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('SUPERVISOR_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_SUPERVISOR_DATABASE');
        db.exec("CREATE TABLE supervisor_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO supervisor_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE mandates(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','active','suspended','completed','expired')),installed_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,cycles_run INTEGER NOT NULL DEFAULT 0,executions INTEGER NOT NULL DEFAULT 0,consecutive_failures INTEGER NOT NULL DEFAULT 0,last_hash TEXT,cost_micro INTEGER NOT NULL DEFAULT 0) STRICT;" +
          "CREATE TABLE supervisor_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,mandate_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER supervisor_event_no_update BEFORE UPDATE ON supervisor_events BEGIN SELECT RAISE(ABORT,'SUPERVISOR_APPEND_ONLY'); END;" +
          "CREATE TRIGGER supervisor_event_no_delete BEFORE DELETE ON supervisor_events BEGIN SELECT RAISE(ABORT,'SUPERVISOR_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app === APP && version === 1) {
        // v1 → v2 adds the money dimension. The cycle and execution budgets
        // are untouched; an existing mandate starts with zero cost spent and
        // its reviewed cost bounds come from its own manifest.
        db.exec('ALTER TABLE mandates ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_SUPERVISOR_SCHEMA');
      const m = db.prepare('SELECT scope FROM supervisor_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('SUPERVISOR_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('SUPERVISOR_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM supervisor_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_SUPERVISOR_CLOCK');
    db.prepare('UPDATE supervisor_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(mandateId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM supervisor_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM supervisor_events').get().s) + 1;
    const entryHash = sha(['supervisor-v1', seq, t, mandateId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO supervisor_events(seq,at,mandate_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)').run(seq, t, mandateId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE supervisor_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }
  function view(row) {
    const manifest = JSON.parse(row.manifest);
    const mandate = manifest.mandate;
    return {
      id: row.id,
      mandate,
      state: row.state,
      reviewHash: row.review_hash,
      installedAt: row.installed_at,
      expiresAt: row.expires_at,
      cyclesRun: row.cycles_run,
      executions: row.executions,
      consecutiveFailures: row.consecutive_failures,
      lastHash: row.last_hash,
      priced: (mandate.costPerExecutionMicro ?? 0) > 0,
      costMicro: row.cost_micro ?? 0,
      costRemainingMicro: Math.max(0, (mandate.maxCostMicro ?? 0) - (row.cost_micro ?? 0))
    };
  }

  // The cost-ledger binding. When a cost ledger is supplied and the mandate is
  // priced, the mandate's money ceiling is opened and reserved in the ledger at
  // approval, every settled execution is charged there, and the mission is
  // closed (releasing the remainder) when the mandate reaches a terminal state.
  // A suspended mandate keeps its mission open, because a suspension is
  // resumable and the money it has not spent is still committed to it.
  const missionIdFor = id => 'autonomy-mandate-' + id;
  function bindCostMission(row) {
    if (costLedger === null) return;
    const mandate = JSON.parse(row.manifest).mandate;
    if (!(mandate.costPerExecutionMicro > 0)) return;
    const missionId = missionIdFor(row.id);
    costLedger.openMission(owner, missionId, mandate.maxCostMicro);
    costLedger.reserve(owner, missionId, mandate.maxCostMicro);
  }
  function chargeCostMission(id, mandate) {
    if (costLedger === null || !(mandate.costPerExecutionMicro > 0)) return;
    costLedger.charge(owner, missionIdFor(id), mandate.costPerExecutionMicro);
  }
  // Each execution is charged in the ledger as it settles, so the spend is
  // already recorded there. Closing the mission therefore settles nothing new
  // (0) and releases whatever reservation is left.
  function settleCostMission(id, mandate) {
    if (costLedger === null || !(mandate.costPerExecutionMicro > 0)) return;
    try { costLedger.closeMission(owner, missionIdFor(id), 0); }
    catch (e) { if (!/MISSION_NOT_OPEN/.test(e instanceof Error ? e.message : '')) throw e; }
  }

  // Install a mandate. The mandate is a proposal until a human approves the
  // exact manifest with the typed confirmation.
  function install(request) {
    if (!exact(request, ['mandate', 'principal'])) deny('INVALID_MANDATE_REQUEST');
    const mandate = normalizeMandate(request.mandate);
    checkAgainstPrincipal(mandate, request.principal);
    return tx(() => {
      const t = now();
      const count = db.prepare('SELECT count(*) AS n FROM mandates').get().n;
      if (count >= MAX_MANDATES) deny('SUPERVISOR_CAPACITY');
      const id = randomUUID();
      const body = {
        schema: 'eternyx-autonomy-mandate-v1',
        scope: owner,
        mandate,
        principal: { level: request.principal.level, subject: request.principal.subject ?? null },
        installedAt: t,
        externalActions: false
      };
      const reviewHash = hash(body);
      db.prepare('INSERT INTO mandates(id,actor,tenant,manifest,review_hash,state,installed_at,expires_at,cycles_run,executions,consecutive_failures,last_hash) VALUES(?,?,?,?,?,?,?,?,0,0,0,NULL)')
        .run(id, owner.actor, owner.tenant, JSON.stringify(body), reviewHash, 'awaiting_review', t, t + mandate.maxDurationMs);
      appendEvent(id, 'installed', { mandateId: mandate.mandateId, level: mandate.level, reviewHash });
      return view(db.prepare('SELECT * FROM mandates WHERE id=?').get(id));
    });
  }

  // Approve a mandate. This is the one human decision in the whole loop, and
  // it happens once.
  function approve(request) {
    if (!exact(request, ['id', 'reviewHash', 'confirmation'])) deny('INVALID_MANDATE_APPROVAL');
    const approved = tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM mandates WHERE id=?').get(request.id);
      if (!row) deny('SUPERVISOR_UNKNOWN_MANDATE');
      if (row.state !== 'awaiting_review') deny('SUPERVISOR_MANDATE_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'APPROVE ' + row.review_hash) deny('SUPERVISOR_APPROVAL_REQUIRED');
      const body = JSON.parse(row.manifest);
      if (hash(body) !== row.review_hash) deny('SUPERVISOR_INTEGRITY');
      // Only one mandate may run unattended at a time. Two concurrent
      // mandates would make the bounds meaningless, because each would be
      // counted against its own budget while the host carried the load of
      // both.
      if (db.prepare("SELECT count(*) AS n FROM mandates WHERE state='active'").get().n > 0) deny('SUPERVISOR_MANDATE_ALREADY_ACTIVE');
      db.prepare("UPDATE mandates SET state='active',expires_at=? WHERE id=?").run(t + body.mandate.maxDurationMs, row.id);
      appendEvent(row.id, 'approved', { reviewHash: row.review_hash, expiresAt: t + body.mandate.maxDurationMs });
      return db.prepare('SELECT * FROM mandates WHERE id=?').get(row.id);
    });
    // Bind the money ceiling in the ledger after the approval is committed.
    // If the ledger refuses (already open, insufficient capacity), revert the
    // approval so the mandate is not active with an unbound budget.
    try { bindCostMission(approved); }
    catch (e) {
      tx(() => {
        db.prepare("UPDATE mandates SET state='awaiting_review' WHERE id=?").run(approved.id);
        appendEvent(approved.id, 'approval_reverted', { reason: e instanceof Error ? e.message : 'COST_BINDING_FAILED' });
      });
      throw e;
    }
    return view(approved);
  }

  // Suspend a mandate. A supervisor that hits ambiguity suspends itself; an
  // operator may also suspend one by hand.
  function suspend(id, reason) {
    return tx(() => {
      const row = db.prepare('SELECT * FROM mandates WHERE id=?').get(id);
      if (!row) deny('SUPERVISOR_UNKNOWN_MANDATE');
      if (row.state !== 'active') return view(row);
      db.prepare("UPDATE mandates SET state='suspended' WHERE id=?").run(id);
      appendEvent(id, 'suspended', { reason: typeof reason === 'string' ? reason : 'MANUAL_SUSPENSION' });
      return view(db.prepare('SELECT * FROM mandates WHERE id=?').get(id));
    });
  }

  // Resume a suspended mandate.
  //
  // This is the one human decision that puts a mandate back into
  // unattended operation, so it is bounded three ways.
  //
  //   1. It needs the same typed confirmation as the approval, bound to the
  //      manifest that was approved. A resume is not a continuation of the
  //      approval, it is a fresh decision to continue it, and it says so.
  //
  //   2. It does not grant more budget. The cycles and executions already
  //      spent are still spent, and the expiry is the expiry the mandate
  //      was approved with. A mandate that ran out of room cannot be
  //      resumed into more room; a new mandate is installed and approved
  //      for that.
  //
  //   3. The number of resumes is bounded. A mandate that fails, is
  //      resumed, fails again and is resumed again is a mandate in a loop,
  //      and an operator loop is still a loop. The count is derived from
  //      the event chain rather than stored, so it cannot be edited.
  //
  // What resume does not do is decide whether it is safe. The supervisor
  // does not know whether an action was left uncertain, so it cannot know
  // that resuming would re-run it. That check belongs to the component that
  // holds both records, and the mandate host makes it.
  function resume(request) {
    if (!exact(request, ['id', 'reviewHash', 'confirmation', 'reason'])) deny('INVALID_MANDATE_RESUME');
    if (!label(request.id)) deny('INVALID_MANDATE_RESUME');
    if (typeof request.reason !== 'string' || request.reason.length === 0 || request.reason.length > 200) deny('INVALID_MANDATE_RESUME');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM mandates WHERE id=?').get(request.id);
      if (!row) deny('SUPERVISOR_UNKNOWN_MANDATE');
      if (row.state !== 'suspended') deny('SUPERVISOR_MANDATE_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'RESUME ' + row.review_hash) deny('SUPERVISOR_APPROVAL_REQUIRED');
      const body = JSON.parse(row.manifest);
      if (hash(body) !== row.review_hash) deny('SUPERVISOR_INTEGRITY');
      if (row.expires_at <= t) deny('MANDATE_EXPIRED');
      const manifest = body.mandate;
      if (row.cycles_run >= manifest.maxCycles) deny('MANDATE_CYCLE_BUDGET_EXHAUSTED');
      if (row.executions >= manifest.maxExecutions) deny('MANDATE_EXECUTION_BUDGET_EXHAUSTED');
      const resumes = db.prepare("SELECT count(*) AS n FROM supervisor_events WHERE mandate_id=? AND kind='resumed'").get(request.id).n;
      if (resumes >= MANDATE_BOUNDS.maxResumes) deny('MANDATE_RESUME_BUDGET_EXHAUSTED');
      db.prepare("UPDATE mandates SET state='active',consecutive_failures=0 WHERE id=?").run(request.id);
      appendEvent(request.id, 'resumed', { reviewHash: row.review_hash, reason: request.reason, resumes: resumes + 1 });
      return view(db.prepare('SELECT * FROM mandates WHERE id=?').get(request.id));
    });
  }

  // The active mandate, or null. Only one mandate may be active at a time:
  // two concurrent unattended mandates would make the bounds meaningless.
  function active() {
    const row = db.prepare("SELECT * FROM mandates WHERE state='active' ORDER BY installed_at DESC LIMIT 1").get();
    return row ? view(row) : null;
  }
  function list() { return db.prepare('SELECT * FROM mandates ORDER BY installed_at').all().map(view); }
  function inspect(id) {
    const row = db.prepare('SELECT * FROM mandates WHERE id=?').get(id);
    if (!row) deny('SUPERVISOR_UNKNOWN_MANDATE');
    return view(row);
  }
  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_SUPERVISOR_LIMIT');
    return db.prepare('SELECT seq,at,mandate_id,kind,detail,entry_hash,prev_hash FROM supervisor_events ORDER BY seq DESC LIMIT ?').all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  // Run one unattended cycle.
  //
  // The cycle claims at most `maxParallelWorkers` items, executes them, and
  // settles them through the durable scheduler. It stops the moment anything
  // is ambiguous: an interrupted item, a lost claim, a dead letter or a tool
  // the mandate does not authorize.
  async function cycle(request) {
    if (!exact(request, ['scheduler', 'source', 'executor'])) deny('INVALID_CYCLE_REQUEST');
    const { scheduler, source, executor } = request;
    if (!scheduler || typeof scheduler.claim !== 'function' || typeof scheduler.settle !== 'function') deny('INVALID_CYCLE_REQUEST');
    if (!source || typeof source.ready !== 'function') deny('INVALID_CYCLE_REQUEST');
    if (!executor || typeof executor.execute !== 'function') deny('INVALID_CYCLE_REQUEST');
    const current = active();
    if (!current) deny('SUPERVISOR_NO_ACTIVE_MANDATE');
    const mandate = current.mandate;
    const limits = LEVEL_LIMITS[mandate.level];
    const priced = (mandate.costPerExecutionMicro ?? 0) > 0;
    const t = now();
    if (current.expiresAt <= t) {
      tx(() => { db.prepare("UPDATE mandates SET state='expired' WHERE id=?").run(current.id); appendEvent(current.id, 'expired', { reason: 'MANDATE_EXPIRED' }); });
      settleCostMission(current.id, mandate);
      deny('MANDATE_EXPIRED');
    }
    if (current.cyclesRun >= mandate.maxCycles) {
      tx(() => { db.prepare("UPDATE mandates SET state='completed' WHERE id=?").run(current.id); appendEvent(current.id, 'completed', { reason: 'CYCLE_BUDGET_EXHAUSTED' }); });
      settleCostMission(current.id, mandate);
      deny('MANDATE_CYCLE_BUDGET_EXHAUSTED');
    }
    if (current.executions >= mandate.maxExecutions) {
      tx(() => { db.prepare("UPDATE mandates SET state='completed' WHERE id=?").run(current.id); appendEvent(current.id, 'completed', { reason: 'EXECUTION_BUDGET_EXHAUSTED' }); });
      settleCostMission(current.id, mandate);
      deny('MANDATE_EXECUTION_BUDGET_EXHAUSTED');
    }
    // A priced mandate has a money ceiling beside its execution ceiling. It is
    // checked before any work is claimed, so a cycle that would overspend is
    // never started and the mandate completes instead of guessing.
    if (priced && current.costMicro + mandate.costPerExecutionMicro > mandate.maxCostMicro) {
      tx(() => { db.prepare("UPDATE mandates SET state='completed' WHERE id=?").run(current.id); appendEvent(current.id, 'completed', { reason: 'COST_BUDGET_EXHAUSTED' }); });
      settleCostMission(current.id, mandate);
      deny('MANDATE_COST_BUDGET_EXHAUSTED');
    }
    const ready = source.ready(t);
    if (!Array.isArray(ready) || ready.length === 0) {
      tx(() => { db.prepare('UPDATE mandates SET cycles_run=cycles_run+1 WHERE id=?').run(current.id); appendEvent(current.id, 'idle', { reason: 'NO_WORK_READY' }); });
      return { mandateId: current.id, cycle: current.cyclesRun + 1, claimed: 0, settled: 0, suspended: false, outcome: 'idle' };
    }
    const moneyRoom = priced ? Math.floor((mandate.maxCostMicro - current.costMicro) / mandate.costPerExecutionMicro) : Infinity;
    const budget = Math.min(limits.maxParallelWorkers, mandate.maxExecutions - current.executions, moneyRoom);
    const claimed = [];
    const settled = [];
    let chargedMicro = 0;
    let suspended = false;
    let reason = null;
    for (const item of ready) {
      if (claimed.length >= budget) break;
      if (!item || typeof item.id !== 'string' || typeof item.reviewHash !== 'string') deny('INVALID_CYCLE_WORK');
      if (!mandate.authorizedTools.includes(item.tool)) {
        suspended = true;
        reason = 'TOOL_NOT_AUTHORIZED';
        break;
      }
      let claim;
      try {
        claim = scheduler.claim(item.store, item.id, item.reviewHash);
      } catch (e) {
        // A claim that could not be taken is not ambiguity: it means the item
        // is busy, dead or already settled. The cycle moves on.
        continue;
      }
      claimed.push(claim);
      let outcome;
      try {
        outcome = await executor.execute(claim, item);
      } catch (e) {
        outcome = { outcome: 'interrupted', error: e instanceof Error ? e.message : 'EXECUTOR_FAILED' };
      }
      const result = scheduler.settle(claim, outcome.outcome, outcome.detail ?? {});
      settled.push({ id: item.id, tool: item.tool, state: result.state, reason: result.reason ?? null });
      // A settled execution is a real execution and is charged once, whether
      // it ended well or not: the work was attempted under the mandate. A
      // dead letter stops the mandate below, and its cost is still counted so
      // a mandate that keeps dead-lettering does not get free attempts.
      if (result.state === 'settled' || result.state === 'dead') {
        if (priced) {
          try { chargeCostMission(current.id, mandate); chargedMicro += mandate.costPerExecutionMicro; }
          catch (e) { suspended = true; reason = e instanceof Error ? e.message : 'COST_LEDGER_UNAVAILABLE'; }
        }
      }
      if (suspended) break;
      if (result.state === 'dead') {
        // A dead letter is a real failure. It is not ambiguity, but it is
        // also not something a supervisor should power through.
        suspended = true;
        reason = result.reason === 'AMBIGUOUS_INTERRUPTION' ? 'AMBIGUOUS_INTERRUPTION' : 'WORK_DEAD_LETTERED';
        break;
      }
      if (result.state !== 'settled') {
        suspended = true;
        reason = result.reason ?? 'WORK_NOT_SETTLED';
        break;
      }
    }
    const state = suspended ? 'suspended' : 'active';
    tx(() => {
      const row = db.prepare('SELECT * FROM mandates WHERE id=?').get(current.id);
      const failures = settled.filter(s => s.state !== 'settled').length;
      db.prepare('UPDATE mandates SET cycles_run=cycles_run+1,executions=executions+?,consecutive_failures=?,last_hash=?,state=?,cost_micro=cost_micro+? WHERE id=?')
        .run(settled.length, row.consecutive_failures + failures, hash(settled), state, chargedMicro, current.id);
      appendEvent(current.id, 'cycle', { cycle: row.cycles_run + 1, claimed: claimed.length, settled: settled.length, suspended, reason, results: settled });
      if (suspended) appendEvent(current.id, 'suspended', { reason });
    });
    return { mandateId: current.id, cycle: current.cyclesRun + 1, claimed: claimed.length, settled: settled.length, suspended, reason, outcome: suspended ? 'suspended' : 'completed' };
  }

  // Run cycles until the mandate stops: it runs out of work, exhausts a
  // bound, expires, or suspends. The number of cycles is itself bounded, so
  // an unattended loop cannot run forever.
  async function pump(request) {
    if (!exact(request, ['scheduler', 'source', 'executor', 'maxCycles'])) deny('INVALID_CYCLE_REQUEST');
    if (!integer(request.maxCycles, 1, MANDATE_BOUNDS.maxCycles)) deny('INVALID_CYCLE_REQUEST');
    const cycles = [];
    for (let i = 0; i < request.maxCycles; i++) {
      let result;
      try {
        result = await cycle({ scheduler: request.scheduler, source: request.source, executor: request.executor });
      } catch (e) {
        cycles.push({ outcome: 'refused', reason: e instanceof Error ? e.message : 'CYCLE_FAILED' });
        break;
      }
      cycles.push(result);
      if (result.suspended || result.outcome === 'idle') break;
    }
    return { cycles, mandate: active() };
  }

  function verify() {
    const rows = db.prepare('SELECT * FROM supervisor_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['supervisor-v1', r.seq, r.at, r.mandate_id, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM supervisor_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ install, approve, suspend, resume, active, list, inspect, cycle, pump, events, verify, close, levels: CONTINUOUS_LEVELS });
}
