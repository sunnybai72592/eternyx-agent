import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { openAgentPolicyStore } from './agent-policy-store.mjs';
import { openAgentRunJournal } from './agent-run-journal.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { openAutonomySupervisor } from './autonomy-supervisor.mjs';

// The unattended-autonomy status snapshot.
//
// An operator running the agent unattended needs one question answered before
// they walk away: what budget is left, what work is in flight, and what has
// already been spent. The pieces exist — a durable policy store, a run journal,
// the authoritative cost ledger and the continuous supervisor's mandates — but
// each speaks only for itself, and reading four stores by hand is exactly the
// kind of step an operator skips at the wrong moment.
//
// This module composes them into one read-only snapshot. It is a reader: it
// opens each store in the operator's own review mode, reads, and closes it
// again. It never writes, never relaxes a mode, and never creates a store that
// is not already on disk. A store that is not configured, or is on disk but
// cannot be read, is reported as unavailable with the reason attached, so the
// snapshot says what it does not know instead of implying a comfortable zero.
export const AGENT_AUTONOMY_STATUS_SCHEMA = 'eternyx-agent-autonomy-status-v2';

const deny = code => { throw new Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const exactScope = v => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === 2 && Object.hasOwn(v, 'actor') && Object.hasOwn(v, 'tenant') &&
  label(v.actor) && label(v.tenant);

const ENV = Object.freeze({
  policy: 'ETERNYX_AGENT_POLICY_STORE',
  journal: 'ETERNYX_AGENT_RUN_JOURNAL',
  ledger: 'ETERNYX_AGENT_COST_LEDGER',
  supervisor: 'ETERNYX_AUTONOMY_SUPERVISOR_PATH'
});

// Read one store from an env-provided path. The same shape for all three so a
// caller cannot tell which one failed: unavailable is unavailable, with a
// reason. A path that is not absolute or is absent is a configuration fact,
// not a crash.
function readStore(env, key, scope, open, read) {
  const name = ENV[key];
  const path = env[name];
  if (path === undefined || path === null || path === '') return { available: false, reason: name + ' is not set' };
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return { available: false, reason: name + ' is not an absolute path' };
  if (!existsSync(path)) return { available: false, reason: 'no store exists at ' + name };
  let store = null;
  try {
    store = open(path);
    return { available: true, value: read(store) };
  } catch (e) {
    return { available: false, reason: e instanceof Error ? e.message : 'the store could not be read' };
  } finally {
    if (store) try { store.close(); } catch {}
  }
}

function policySummary(store) {
  const status = store.status();
  const active = status.active;
  return Object.freeze({
    state: status.state,
    active: active ? Object.freeze({
      id: active.id,
      policyId: active.policyId,
      objective: active.objective,
      authorizedTools: active.authorizedTools,
      calls: active.calls,
      maxCalls: active.maxCalls,
      remaining: active.remaining,
      costMicro: active.costMicro,
      maxCostMicro: active.maxCostMicro,
      costRemainingMicro: active.costRemainingMicro,
      expiresAt: active.expiresAt
    }) : null,
    policies: status.policies.length,
    verify: store.verify().valid
  });
}

function journalSummary(store) {
  const status = store.status();
  const runs = store.list();
  return Object.freeze({
    runs: status.runs,
    byState: Object.freeze({ ...status.states }),
    resumable: Object.freeze(runs.filter(r => r.state === 'running').map(r => Object.freeze({ runId: r.runId, objective: r.objective, steps: r.steps, updatedAt: r.updatedAt }))),
    verify: store.verify().valid
  });
}

function ledgerSummary(store, scope) {
  const totals = store.totals(scope);
  const missions = store.missions(scope);
  return Object.freeze({
    missions: totals.missions,
    spentMicro: totals.spentMicro,
    reservedMicro: totals.reservedMicro,
    overCeiling: Object.freeze(missions.filter(m => !m.withinCeiling).map(m => m.missionId))
  });
}

// A mandate as the operator needs to see it: what it is, whether it is the one
// running, how much of its execution and money budget is left, and — for a
// suspended mandate — the review hash and reason a resume needs. The resume
// itself still requires a typed confirmation; the snapshot only tells the
// operator which mandates are candidates.
function mandateView(m) {
  return Object.freeze({
    id: m.id,
    mandateId: m.mandate.mandateId,
    objective: m.mandate.objective,
    level: m.mandate.level,
    state: m.state,
    reviewHash: m.reviewHash,
    executions: m.executions,
    maxExecutions: m.mandate.maxExecutions,
    cyclesRun: m.cyclesRun,
    maxCycles: m.mandate.maxCycles,
    priced: m.priced,
    costMicro: m.costMicro,
    costRemainingMicro: m.costRemainingMicro,
    expiresAt: m.expiresAt
  });
}

function supervisorSummary(store) {
  const mandates = store.list();
  const active = mandates.find(m => m.state === 'active') ?? null;
  const byState = {};
  for (const m of mandates) byState[m.state] = (byState[m.state] ?? 0) + 1;
  return Object.freeze({
    mandates: mandates.length,
    byState: Object.freeze(byState),
    active: active ? mandateView(active) : null,
    resumable: Object.freeze(mandates.filter(m => m.state === 'suspended').map(mandateView)),
    verify: store.verify().valid
  });
}

export function measureAgentAutonomy({ env = process.env, scope = { actor: 'local-operator', tenant: 'local' }, clock = Date.now } = {}) {
  if (!exactScope(scope)) deny('INVALID_AUTONOMY_STATUS_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_AUTONOMY_STATUS_CLOCK');

  const policy = readStore(env, 'policy', scope,
    path => openAgentPolicyStore(path, { mode: 'local-rehearsal', scope, clock }),
    policySummary);
  const journal = readStore(env, 'journal', scope,
    path => openAgentRunJournal(path, { mode: 'local-rehearsal', scope, clock }),
    journalSummary);
  const ledger = readStore(env, 'ledger', scope,
    path => openCostLedger(path, { clock }),
    store => ledgerSummary(store, scope));
  const supervisor = readStore(env, 'supervisor', scope,
    path => openAutonomySupervisor(path, { mode: 'local-rehearsal', scope, clock }),
    supervisorSummary);

  // A budget is "open" when an active policy still has calls or money left.
  // That is the single fact an operator most wants before walking away, so it
  // is lifted to the top of the snapshot rather than buried in the policy
  // section.
  const active = policy.available ? policy.value.active : null;
  const budgetOpen = active !== null && (active.remaining > 0 && (active.maxCostMicro === 0 || active.costRemainingMicro > 0));
  const resumable = journal.available ? journal.value.resumable.length : null;
  const resumableMandates = supervisor.available ? supervisor.value.resumable.length : null;

  return {
    schema: AGENT_AUTONOMY_STATUS_SCHEMA,
    at: clock(),
    scope: { actor: scope.actor, tenant: scope.tenant },
    budgetOpen,
    resumableRuns: resumable,
    resumableMandates,
    policy: policy.available ? { available: true, ...policy.value } : { available: false, reason: policy.reason },
    journal: journal.available ? { available: true, ...journal.value } : { available: false, reason: journal.reason },
    ledger: ledger.available ? { available: true, ...ledger.value } : { available: false, reason: ledger.reason },
    supervisor: supervisor.available ? { available: true, ...supervisor.value } : { available: false, reason: supervisor.reason },
    sources: Object.freeze({
      policy: ENV.policy,
      journal: ENV.journal,
      ledger: ENV.ledger,
      supervisor: ENV.supervisor
    })
  };
}
