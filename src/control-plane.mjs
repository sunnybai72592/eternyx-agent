import { existsSync } from 'node:fs';
import { openAuditChain } from './audit-chain.mjs';
import { openCapabilityRegistry } from './capability-registry.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { openDurableScheduler } from './durable-scheduler.mjs';
import { openHostedLease } from './hosted-lease.mjs';
import { openInferenceGateway } from './inference-gateway.mjs';
import { openObjectiveQueue } from './objective-queue.mjs';
import { openObjectiveRuntime } from './objective-runtime.mjs';
import { openObservability } from './observability.mjs';
import { openPolicyArtifacts } from './policy-artifacts.mjs';
import { openSemanticMemory } from './semantic-memory.mjs';

const deny = code => { throw Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const exactScope = value => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === 2 && Object.hasOwn(value, 'actor') && Object.hasOwn(value, 'tenant') &&
  label(value.actor) && label(value.tenant);

export const CONTROL_PLANE_SCHEMA = 'eternyx-control-plane-v1';
export const DEFAULT_SCOPE = Object.freeze({ actor: 'local-operator', tenant: 'local' });

// Every governed subsystem that keeps durable state is described here in one
// place. The description says where the store lives, how it is opened in a
// read-only mode, what its state looks like and whether it carries a
// hash-chained log that can be recomputed.
//
// The control plane never writes to a subsystem store and never relaxes a
// mode. It opens each store exactly as the operator's own review CLI would,
// and it refuses to open a store that is not already present on disk, so a
// status request can never create an empty database.
export const SUBSYSTEMS = Object.freeze([
  {
    id: 'inference-gateway',
    env: 'ETERNYX_INFERENCE_GATEWAY_PATH',
    open: (path, scope) => openInferenceGateway(path, { mode: 'offline-review', scope }),
    read: store => ({ transports: store.status().transports.length, routes: Object.keys(store.status().routes).length, calls: store.status().calls, spentMicro: store.status().spentMicro, dailyCeilingMicro: store.status().dailyCeilingMicro }),
    chain: store => store.verify()
  },
  {
    id: 'capability-registry',
    env: 'ETERNYX_CAPABILITY_REGISTRY_PATH',
    open: (path, scope) => openCapabilityRegistry(path, { mode: 'offline-review', scope }),
    read: store => ({ promotions: store.list().length, levels: store.currentLevels() }),
    chain: store => store.verify()
  },
  {
    id: 'policy-artifacts',
    env: 'ETERNYX_POLICY_ARTIFACTS_PATH',
    open: (path, scope) => openPolicyArtifacts(path, { mode: 'offline-review', scope }),
    read: store => ({ artifacts: store.list().length }),
    chain: store => store.verify()
  },
  {
    id: 'objective-runtime',
    env: 'ETERNYX_OBJECTIVE_RUNTIME_PATH',
    open: (path, scope) => openObjectiveRuntime(path, { mode: 'offline-review', scope }),
    read: store => ({ runs: store.runs(100).length }),
    chain: store => store.verify()
  },
  {
    id: 'semantic-memory',
    env: 'ETERNYX_SEMANTIC_MEMORY_PATH',
    open: (path, scope) => openSemanticMemory(path, { mode: 'offline-rehearsal', scope }),
    read: store => ({ records: store.list().length }),
    chain: store => store.verify()
  },
  {
    id: 'hosted-lease',
    env: 'ETERNYX_HOSTED_LEASE_PATH',
    open: path => openHostedLease(path, { mode: 'local-rehearsal' }),
    read: store => ({ holders: store.holders().length }),
    chain: store => store.verify()
  },
  {
    id: 'durable-scheduler',
    env: 'ETERNYX_MISSION_SCHEDULER_PATH',
    open: path => openDurableScheduler(path, { mode: 'local-rehearsal' }),
    read: store => ({ ...store.status() }),
    chain: store => store.verify()
  },
  {
    id: 'objective-queue',
    env: 'ETERNYX_QUEUE_PATH',
    open: path => openObjectiveQueue(path, { mode: 'local-rehearsal' }),
    read: (store, scope) => ({ objectives: store.scope(scope).list().length }),
    chain: null
  },
  {
    id: 'cost-ledger',
    env: 'ETERNYX_COST_LEDGER_PATH',
    open: (path, scope, options) => openCostLedger(path, { clock: options.clock }),
    read: (store, scope) => ({ totals: store.totals(scope) }),
    chain: null
  },
  {
    id: 'audit-chain',
    env: 'ETERNYX_AUDIT_CHAIN_PATH',
    open: (path, scope, options) => openAuditChain(path, { key: options.key }),
    read: (store, scope) => ({ head: store.head(), entries: store.entries(scope, 1000).length }),
    chain: store => store.verify()
  },
  {
    // The observability store is the surface that says whether the other
    // surfaces are healthy, so it belongs on the operator's single screen
    // like every other subsystem that keeps durable state.
    id: 'observability',
    env: 'ETERNYX_OBSERVABILITY_PATH',
    open: (path, scope) => openObservability(path, { mode: 'offline-rehearsal', scope }),
    read: store => {
      const report = store.report();
      return {
        objectives: report.objectives.length,
        alerts: report.alerts.length,
        stale: report.stale.length,
        incidents: report.incidents.length
      };
    },
    chain: store => store.verify()
  }
]);

const FINDING_CODES = Object.freeze({
  MISSING: 'CONTROL_PLANE_STORE_MISSING',
  UNREADABLE: 'CONTROL_PLANE_STORE_UNREADABLE',
  SCOPE: 'CONTROL_PLANE_SCOPE_MISMATCH',
  CHAIN: 'CONTROL_PLANE_CHAIN_INVALID',
  KEY: 'CONTROL_PLANE_AUDIT_KEY_MISSING',
  EMPTY: 'CONTROL_PLANE_NO_SUBSYSTEMS_CONFIGURED'
});

function findingCode(message) {
  return typeof message === 'string' && message.endsWith('_SCOPE_DENIED') ? FINDING_CODES.SCOPE : FINDING_CODES.UNREADABLE;
}

// The control plane is the operator's single view of the system: one status,
// one doctor, one verification across every governed subsystem that keeps
// durable state.
//
// It is a reader. It does not approve, activate, dispatch or repair anything,
// and it cannot open a store that does not already exist. What it does is
// refuse to hide a subsystem: a store that is configured but absent, a store
// that cannot be read, and a store whose hash chain no longer recomputes are
// all findings, not silent omissions.
export function openControlPlane({ env = process.env, scope = DEFAULT_SCOPE, key = null, clock = Date.now, subsystems = SUBSYSTEMS } = {}) {
  if (!exactScope(scope)) deny('INVALID_CONTROL_PLANE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_CONTROL_PLANE_CLOCK');
  if (!Array.isArray(subsystems)) deny('INVALID_CONTROL_PLANE_SUBSYSTEMS');

  const opened = [];
  const cache = new Map();

  function finding(code, subsystem, detail, severity = 'error') {
    return { code, subsystem, severity, detail: String(detail) };
  }

  // A store is opened once and kept, so repeated status or verification calls
  // read the same snapshot of the same database rather than reopening it.
  function ensure(descriptor) {
    if (cache.has(descriptor.id)) return cache.get(descriptor.id);
    const path = env?.[descriptor.env];
    if (typeof path !== 'string' || path.length === 0) {
      const entry = { configured: false, present: false, store: null, error: null };
      cache.set(descriptor.id, entry);
      return entry;
    }
    if (descriptor.id === 'audit-chain' && !key) {
      const entry = { configured: true, present: existsSync(path), store: null, error: 'the audit chain needs a signing key to be read', code: FINDING_CODES.KEY };
      cache.set(descriptor.id, entry);
      return entry;
    }
    if (!existsSync(path)) {
      const entry = { configured: true, present: false, store: null, error: 'the configured store is not present on disk', code: FINDING_CODES.MISSING };
      cache.set(descriptor.id, entry);
      return entry;
    }
    let store = null;
    let error = null;
    try {
      store = descriptor.open(path, scope, { key, clock });
      opened.push(store);
    } catch (caught) {
      error = caught?.message ?? 'the store could not be opened';
    }
    const entry = { configured: true, present: true, store, error, code: error ? findingCode(error) : null };
    cache.set(descriptor.id, entry);
    return entry;
  }

  function probe(descriptor) {
    const entry = ensure(descriptor);
    if (entry.error) {
      return { id: descriptor.id, configured: entry.configured, present: entry.present, state: null, chain: null, findings: [finding(entry.code, descriptor.id, entry.error)] };
    }
    if (!entry.store) {
      return { id: descriptor.id, configured: entry.configured, present: entry.present, state: null, chain: null, findings: [] };
    }
    try {
      const state = descriptor.read ? descriptor.read(entry.store, scope) : null;
      let chain = null;
      if (descriptor.chain) {
        chain = descriptor.chain(entry.store);
        if (!chain.valid) {
          return { id: descriptor.id, configured: entry.configured, present: entry.present, state, chain, findings: [finding(FINDING_CODES.CHAIN, descriptor.id, chain.reason ?? 'the chain did not recompute')] };
        }
      }
      return { id: descriptor.id, configured: entry.configured, present: entry.present, state, chain, findings: [] };
    } catch (caught) {
      return { id: descriptor.id, configured: entry.configured, present: entry.present, state: null, chain: null, findings: [finding(findingCode(caught?.message), descriptor.id, caught?.message ?? 'the store could not be read')] };
    }
  }

  function status() {
    const reports = subsystems.map(probe);
    const findings = reports.flatMap(report => report.findings);
    const configured = reports.filter(report => report.configured).length;
    const present = reports.filter(report => report.present).length;
    // A surface with nothing configured is not a healthy surface. It is a
    // surface with nothing to say, and it says so.
    if (configured === 0) findings.push(finding(FINDING_CODES.EMPTY, 'control-plane', 'no subsystem store is configured', 'warning'));
    const errors = findings.filter(item => item.severity === 'error').length;
    return {
      schema: CONTROL_PLANE_SCHEMA,
      at: clock(),
      state: errors > 0 ? 'degraded' : findings.length > 0 ? 'attention' : 'healthy',
      scope: { actor: scope.actor, tenant: scope.tenant },
      totals: { subsystems: reports.length, configured, present, findings: findings.length, errors },
      subsystems: reports.map(report => ({
        id: report.id,
        configured: report.configured,
        present: report.present,
        state: report.state,
        chain: report.chain ? { valid: report.chain.valid, entries: report.chain.entries ?? null, reason: report.chain.reason ?? null } : null,
        findings: report.findings.map(item => item.code)
      })),
      findings
    };
  }

  // Verification is separate from status on purpose: status answers "what is
  // there", verification answers "is any of it still intact".
  function verify() {
    const reports = subsystems.map(probe);
    const chains = reports
      .filter(report => report.chain !== null)
      .map(report => ({ id: report.id, valid: report.chain.valid, entries: report.chain.entries ?? null, reason: report.chain.reason ?? null, brokenAt: report.chain.brokenAt ?? null }));
    const unreadable = reports.filter(report => report.findings.some(item => item.code === FINDING_CODES.UNREADABLE || item.code === FINDING_CODES.SCOPE)).map(report => report.id);
    return {
      schema: CONTROL_PLANE_SCHEMA,
      valid: chains.every(chain => chain.valid) && unreadable.length === 0,
      chains,
      unreadable
    };
  }

  function doctor() {
    const report = status();
    return {
      schema: CONTROL_PLANE_SCHEMA,
      state: report.state,
      findings: report.findings,
      errors: report.totals.errors,
      checked: report.totals.subsystems
    };
  }

  function close() {
    while (opened.length) {
      const store = opened.pop();
      try { store.close(); } catch { /* a closed store must not hide the others */ }
    }
  }

  return Object.freeze({ status, verify, doctor, close });
}
