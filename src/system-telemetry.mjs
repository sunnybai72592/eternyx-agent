import { existsSync } from 'node:fs';
import { openAuditChain } from './audit-chain.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { openHostedLease } from './hosted-lease.mjs';
import { openInferenceGateway } from './inference-gateway.mjs';
import { openObjectiveQueue } from './objective-queue.mjs';
import { openObservability, SLOS, sloById } from './observability.mjs';

// Self-observability: the subsystems report their own numbers.
//
// Phase S declared six service objectives and Phase T proved that a mission
// can be accepted end to end. Both left the same hole: the objectives were
// named against subsystems whose measurements were not wired in, so the
// queue, the gateway, the lease and the audit chain did not report their own
// numbers into the store. The acceptance recorded values it computed itself
// -- "the success rate is one, the chain is intact" -- so the store proved
// the acceptance's own arithmetic rather than the system's own behaviour.
//
// This module closes that hole in the only honest way available: each
// objective is derived from the store that owns the facts behind it, and the
// derivation is refused rather than approximated when the facts cannot be
// read.
//
// The rules are these.
//
//   1. A measurement belongs to the subsystem that owns its facts. The queue
//      reports dispatch latency because the queue is the only thing that
//      knows when an objective was approved and when it was dispatched.
//
//   2. A subsystem that cannot be read yields an *unmeasured* objective with
//      a stated reason. It never yields a value. An absent store, a missing
//      signing key and a scope mismatch are all facts about the world, and
//      the honest report of them is silence with a reason attached.
//
//   3. An objective with no samples stays off the alert list, because the
//      alert list is for signals and not for silence. This module therefore
//      never records a placeholder to make an objective look measured.
//
// The module is a reader. It opens each store in the operator's own review
// mode and closes it again; it never writes to a subsystem store, never
// relaxes a mode and never creates a store that is not already on disk.
export const SYSTEM_TELEMETRY_SCHEMA = 'eternyx-system-telemetry-v1';

const deny = code => { throw Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const exactScope = value => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === 2 && Object.hasOwn(value, 'actor') && Object.hasOwn(value, 'tenant') &&
  label(value.actor) && label(value.tenant);

const ENV = Object.freeze({
  queue: 'ETERNYX_QUEUE_PATH',
  gateway: 'ETERNYX_INFERENCE_GATEWAY_PATH',
  lease: 'ETERNYX_HOSTED_LEASE_PATH',
  audit: 'ETERNYX_AUDIT_CHAIN_PATH',
  ledger: 'ETERNYX_COST_LEDGER_PATH',
  observability: 'ETERNYX_OBSERVABILITY_PATH'
});

// One measurement against one objective.
//
// The shape is deliberately narrow. A measurement either has a value that
// was derived from a store, or it has a reason why no value could be
// derived. There is no third state, and there is no way to invent one.
function measured(sloId, value, detail = null) {
  const slo = sloById(sloId);
  return { sloId: slo.id, subsystem: slo.subsystem, state: 'measured', value, reason: null, detail };
}

function unmeasured(sloId, reason, detail = null) {
  const slo = sloById(sloId);
  return { sloId: slo.id, subsystem: slo.subsystem, state: 'unmeasured', value: null, reason, detail };
}

// The mission success rate, from the queue's own terminal states.
//
// Only completed and failed objectives count. An objective that was
// cancelled, expired or interrupted has not succeeded and has not failed:
// it was withdrawn, and counting it as a failure would make a deliberate
// cancellation look like an outage. They are reported in the detail so the
// operator can see them.
function measureMissionSuccessRate(objectives) {
  const completed = objectives.filter(o => o.state === 'completed').length;
  const failed = objectives.filter(o => o.state === 'failed').length;
  const withdrawn = objectives.filter(o => ['cancelled', 'expired', 'interrupted'].includes(o.state)).length;
  const attempted = completed + failed;
  if (attempted === 0) {
    return unmeasured('mission.success-rate', 'no objective has reached a terminal outcome yet', { completed, failed, withdrawn });
  }
  return measured('mission.success-rate', completed / attempted, { completed, failed, withdrawn, attempted });
}

// The dispatch latency, from the queue's own approval and dispatch stamps.
//
// The reported number is the worst observed latency rather than the mean:
// the objective is an at-most ceiling, and the only value that can breach a
// ceiling is the slowest one. A mean would hide exactly the case the
// objective exists to catch.
function measureDispatchLatency(objectives) {
  const samples = objectives
    .filter(o => o.approvedAt > 0 && o.dispatchedAt > 0)
    .map(o => ({ id: o.id, latencyMs: o.dispatchedAt - o.approvedAt }));
  if (samples.length === 0) {
    return unmeasured('queue.dispatch-latency', 'no objective has been dispatched since its approval was recorded', { samples: 0 });
  }
  const worst = samples.reduce((a, b) => (b.latencyMs > a.latencyMs ? b : a));
  return measured('queue.dispatch-latency', worst.latencyMs, { samples: samples.length, worstMs: worst.latencyMs, worstObjectiveId: worst.id });
}

// The lease exclusivity, from the lease's own event log.
//
// Exclusivity is not a flag the lease store keeps; it is a property of the
// sequence of events, so it is computed from them. Two things break it: an
// acquisition granted while the previous holder's lease was still live, and
// a fence that did not increase. The rate is the share of acquisitions that
// were exclusive.
function measureLeaseExclusivity(events) {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const acquisitions = ordered.filter(e => e.kind === 'acquired');
  if (acquisitions.length === 0) {
    return unmeasured('lease.exclusivity', 'the lease has never been acquired', { acquisitions: 0 });
  }
  const live = new Map();
  const violations = [];
  for (const event of ordered) {
    const state = live.get(event.name) ?? null;
    if (event.kind === 'acquired') {
      if (state && state.expiresAt > event.at) {
        violations.push({ seq: event.seq, name: event.name, reason: 'LEASE_GRANTED_WHILE_LIVE', holder: event.holder, fence: event.fence });
      }
      if (state && event.fence <= state.fence) {
        violations.push({ seq: event.seq, name: event.name, reason: 'LEASE_FENCE_NOT_MONOTONIC', holder: event.holder, fence: event.fence });
      }
      live.set(event.name, { holder: event.holder, fence: event.fence, expiresAt: event.detail?.expiresAt ?? 0 });
      continue;
    }
    if (event.kind === 'renewed') {
      if (!state || event.fence !== state.fence) {
        violations.push({ seq: event.seq, name: event.name, reason: 'LEASE_RENEWED_BY_A_FENCED_OUT_HOLDER', holder: event.holder, fence: event.fence });
      }
      live.set(event.name, { holder: event.holder, fence: event.fence, expiresAt: event.detail?.expiresAt ?? state?.expiresAt ?? 0 });
      continue;
    }
    // A released or expired lease is not live: the next acquisition is not
    // an overlap.
    live.delete(event.name);
  }
  const rate = 1 - violations.length / acquisitions.length;
  return measured('lease.exclusivity', rate, { acquisitions: acquisitions.length, violations: violations.length, detail: violations.slice(0, 20) });
}

// Open a store that is already on disk, in the review mode the operator's
// own CLI would use, and report why it could not be opened instead of
// pretending it was empty.
function withStore(env, name, scope, key, clock, open, read) {
  const path = env?.[ENV[name]];
  if (typeof path !== 'string' || path.length === 0) return { available: false, reason: 'the store is not configured', value: null };
  if (!existsSync(path)) return { available: false, reason: 'the configured store is not present on disk', value: null };
  let store = null;
  try {
    store = open(path);
  } catch (caught) {
    return { available: false, reason: caught?.message ?? 'the store could not be opened', value: null };
  }
  try {
    return { available: true, reason: null, value: read(store) };
  } catch (caught) {
    return { available: false, reason: caught?.message ?? 'the store could not be read', value: null };
  } finally {
    try { store?.close(); } catch { /* a closed store must not hide the others */ }
  }
}

// Measure every objective the system declares, from the stores that own the
// facts behind them.
//
// The result is a list of measurements, one per objective, in the order the
// objectives are declared. An objective whose subsystem cannot be read is
// present in the list and unmeasured, so the list always covers the whole
// contract and never quietly omits one.
export function measureSystem({ env = process.env, scope = { actor: 'local-operator', tenant: 'local' }, key = null, clock = Date.now } = {}) {
  if (!exactScope(scope)) deny('INVALID_TELEMETRY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_TELEMETRY_CLOCK');
  if (key !== null && !Buffer.isBuffer(key)) deny('INVALID_TELEMETRY_KEY');

  const queue = withStore(env, 'queue', scope, key, clock,
    path => openObjectiveQueue(path, { mode: 'local-rehearsal', clock }),
    store => store.scope(scope).list());
  const gateway = withStore(env, 'gateway', scope, key, clock,
    path => openInferenceGateway(path, { mode: 'offline-review', scope, clock }),
    store => store.summary());
  const lease = withStore(env, 'lease', scope, key, clock,
    path => openHostedLease(path, { mode: 'local-rehearsal', clock }),
    store => store.events(1000));
  const audit = withStore(env, 'audit', scope, key, clock,
    path => {
      if (!key) throw Error('the audit chain needs a signing key to be read');
      return openAuditChain(path, { key, clock });
    },
    store => store.verify());
  const ledger = withStore(env, 'ledger', scope, key, clock,
    path => openCostLedger(path, { clock }),
    store => store.missions(scope));

  const measurements = [];

  measurements.push(queue.available
    ? measureMissionSuccessRate(queue.value)
    : unmeasured('mission.success-rate', queue.reason));
  measurements.push(queue.available
    ? measureDispatchLatency(queue.value)
    : unmeasured('queue.dispatch-latency', queue.reason));

  measurements.push(gateway.available
    ? (gateway.value.attempted === 0
        ? unmeasured('inference.availability', 'no model call has reached a transport yet', { attempted: 0, byState: gateway.value.byState })
        : measured('inference.availability', gateway.value.availability, { attempted: gateway.value.attempted, byState: gateway.value.byState }))
    : unmeasured('inference.availability', gateway.reason));

  measurements.push(lease.available
    ? measureLeaseExclusivity(lease.value)
    : unmeasured('lease.exclusivity', lease.reason));

  measurements.push(audit.available
    ? measured('audit.integrity', audit.value.valid ? 1 : 0, { entries: audit.value.entries, reason: audit.value.reason, brokenAt: audit.value.brokenAt })
    : unmeasured('audit.integrity', audit.reason));

  // The budget objective has two owners, and both are read. The gateway
  // holds the tenant's daily ceiling; the cost ledger holds each mission's
  // own ceiling. The objective is one only when every source that could be
  // read is inside its ceiling, and a source that could not be read is
  // named in the detail rather than assumed.
  const overCeiling = ledger.available ? ledger.value.filter(mission => !mission.withinCeiling) : [];
  if (!gateway.available && !ledger.available) {
    measurements.push(unmeasured('budget.daily-ceiling', gateway.reason));
  } else {
    const dailyOk = gateway.available ? gateway.value.withinDailyCeiling : true;
    measurements.push(measured('budget.daily-ceiling', dailyOk && overCeiling.length === 0 ? 1 : 0, {
      spentMicro: gateway.available ? gateway.value.spentMicro : null,
      dailyCeilingMicro: gateway.available ? gateway.value.dailyCeilingMicro : null,
      withinDailyCeiling: gateway.available ? gateway.value.withinDailyCeiling : null,
      gatewayReason: gateway.available ? null : gateway.reason,
      missions: ledger.available ? ledger.value.length : null,
      overCeiling: overCeiling.map(mission => mission.missionId),
      ledgerReason: ledger.available ? null : ledger.reason
    }));
  }

  return {
    schema: SYSTEM_TELEMETRY_SCHEMA,
    at: clock(),
    scope: { actor: scope.actor, tenant: scope.tenant },
    objectives: SLOS.map(slo => slo.id),
    measurements
  };
}

// Record the measured objectives into the observability store.
//
// Only a measured objective is recorded. An unmeasured one is returned as
// unmeasured and never written, so the store's own silence stays visible as
// silence rather than being filled with a placeholder that would look like a
// passing measurement.
export async function recordSystemMeasurements(observability, measurements) {
  if (!observability || typeof observability.record !== 'function') deny('INVALID_OBSERVABILITY_STORE');
  if (!Array.isArray(measurements)) deny('INVALID_TELEMETRY_MEASUREMENTS');
  const recorded = [];
  const unmeasuredList = [];
  for (const measurement of measurements) {
    const slo = sloById(measurement.sloId);
    if (measurement.state === 'unmeasured') {
      unmeasuredList.push({ sloId: slo.id, reason: measurement.reason });
      continue;
    }
    if (typeof measurement.value !== 'number' || !Number.isFinite(measurement.value)) deny('INVALID_TELEMETRY_VALUE');
    const result = await observability.record(slo.id, measurement.value, {
      detail: { source: 'system-telemetry', subsystem: slo.subsystem, ...(measurement.detail ?? {}) }
    });
    recorded.push({ sloId: slo.id, value: measurement.value, ok: result.ok, target: slo.target, comparator: slo.comparator });
  }
  return { recorded, unmeasured: unmeasuredList };
}

// The operator's surface: measure, and measure into the store.
//
// The telemetry opens the observability store only for the duration of a
// record, and never creates a subsystem store that is not already there.
export function openSystemTelemetry({ env = process.env, scope = { actor: 'local-operator', tenant: 'local' }, key = null, clock = Date.now } = {}) {
  if (!exactScope(scope)) deny('INVALID_TELEMETRY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_TELEMETRY_CLOCK');

  function measure() {
    return measureSystem({ env, scope, key, clock });
  }

  // Record the measurements into the observability store.
  //
  // The caller may hand in a measurement set it already has, which is what
  // the measurement loop does: it measures once and records that same set,
  // so the numbers in the store are the numbers that were measured. Without
  // a set, the telemetry measures for itself.
  async function record(measurementSet = null) {
    const measurements = measurementSet === null
      ? measure()
      : (Array.isArray(measurementSet) ? { measurements: measurementSet } : measurementSet);
    const path = env?.[ENV.observability];
    if (typeof path !== 'string' || path.length === 0) {
      return { schema: SYSTEM_TELEMETRY_SCHEMA, at: clock(), scope: { actor: scope.actor, tenant: scope.tenant }, recorded: [], unmeasured: measurements.measurements.filter(m => m.state === 'unmeasured').map(m => ({ sloId: m.sloId, reason: m.reason })), reason: 'the observability store is not configured' };
    }
    if (!existsSync(path)) {
      // The observability store is the sink the telemetry writes into, not
      // one of the subsystems it measures, so it is created when it is
      // configured and missing. The measured stores are never created: a
      // telemetry layer that made a subsystem appear would be measuring a
      // store it had just invented.
      const created = openObservability(path, { mode: 'offline-rehearsal', scope, clock });
      try {
        const result = await recordSystemMeasurements(created, measurements.measurements);
        return {
          schema: SYSTEM_TELEMETRY_SCHEMA,
          at: clock(),
          scope: { actor: scope.actor, tenant: scope.tenant },
          recorded: result.recorded,
          unmeasured: result.unmeasured,
          alerts: created.alerts()
        };
      } finally {
        try { created.close(); } catch { /* already closed */ }
      }
    }
    const observability = openObservability(path, { mode: 'offline-rehearsal', scope, clock });
    try {
      const result = await recordSystemMeasurements(observability, measurements.measurements);
      return {
        schema: SYSTEM_TELEMETRY_SCHEMA,
        at: clock(),
        scope: { actor: scope.actor, tenant: scope.tenant },
        recorded: result.recorded,
        unmeasured: result.unmeasured,
        alerts: observability.alerts()
      };
    } finally {
      try { observability.close(); } catch { /* already closed */ }
    }
  }

  return Object.freeze({ measure, record });
}
