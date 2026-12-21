// The observability collector: a supervised, fenced writer that keeps the
// service objectives current.
//
// Phase S declared the objectives. Phase U made every objective a derivation
// from the store that owns the facts behind it. Phase T made a measurement
// that has aged out of its window report itself as stale rather than as a
// pass. Together they solved the arithmetic and left the clock alone.
//
// Nothing in this repository ever ran the measurement loop on a schedule.
// `npm run measure:loop` swept once and stopped. The objectives therefore
// went stale the moment the operator stopped watching, and the design
// answered that by calling the objective stale, which is honest and useless:
// a system that measures itself only when somebody asks is a system whose
// objectives are wrong by default.
//
// The missing piece is a writer that somebody does not have to ask. It has to
// have three properties that the loop did not have.
//
//   1. It must be supervised. A collector that dies silently takes the
//      objectives with it, and the whole point of the collector is that the
//      objectives are current while nobody is looking.
//
//   2. It must be fenced. Two collectors writing the same objectives would
//      interleave their measurements, and an operator reading the store
//      could not say which host said what or which writer was current. The
//      hosted execution store already has the right contract for this: a
//      work item, a lease, a monotonic fence and a takeover.
//
//   3. It must be attributable. Every measurement the collector writes is
//      stamped with the host, the work item and the fence that wrote it, so
//      the store can later answer "which host was current at this moment".
//
// The rules are these.
//
//   * The collector claims the collector work item under a verified
//     principal, and the tenant of that principal must be the tenant of the
//     observability store. A collector for another tenant cannot write into
//     this tenant's objectives, and the refusal is explicit
//     (`COLLECTOR_TENANT_MISMATCH`) rather than silent.
//
//   * The lease is renewed before every sweep, not after. A collector whose
//     renewal failed has been fenced out: another host took the work over
//     and moved the fence up. A fenced-out collector stops writing. It does
//     not write one last measurement "because it had the data", because a
//     measurement written by a host that no longer holds the work is a
//     measurement from the past pretending to be the present.
//
//   * The measurement itself is never invented. The collector measures
//     through the system telemetry, exactly as the loop did, and records
//     exactly what the telemetry derived. An objective that could not be
//     measured stays unmeasured.
//
//   * The continuity audit is what makes the fence mean something. It reads
//     the measurements back with their stamps and looks for a measurement
//     whose fence is lower than the fence of a measurement that came before
//     it. Such a measurement is a write from a stale writer, and the audit
//     reports it rather than treating the store as healthy.
//
// What this does not close: the collector runs as a process on one machine
// against one filesystem. It is not installed as a system service, there is
// no scheduler that restarts it, no watchdog that notices the process died
// and no deployment that runs it on more than one host. The supervised
// property is enforced by the protocol (a fenced-out collector stops
// writing) and not by an external supervisor that restarts it. The
// continuity audit is read from the store on demand and does not watch the
// store continuously. No network partition, clock skew, replicated store or
// database failover was exercised, and no external action of any kind was
// taken.
import { openObservability } from './observability.mjs';
import { openSystemTelemetry, measureSystem, recordSystemMeasurements } from './system-telemetry.mjs';
import { openHostedExecution } from './hosted-execution.mjs';
import { scopeFromPrincipal } from './mission-identity.mjs';
import { createPrincipalAuthority } from './principal.mjs';

const deny = code => { throw Error(code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const label = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

export const OBSERVABILITY_COLLECTOR_SCHEMA = 'eternyx-observability-collector-v1';
export const COLLECTOR_WORK_ID = 'observability-collector';
export const DEFAULT_COLLECTOR_LEASE_MS = 30000;
export const DEFAULT_COLLECTOR_INTERVAL_MS = 60000;

const ENV = Object.freeze({
  observability: 'ETERNYX_OBSERVABILITY_PATH',
  hosted: 'ETERNYX_HOSTED_STORE',
  key: 'ETERNYX_HOSTED_KEY',
  token: 'ETERNYX_HOSTED_TOKEN'
});

// The collector.
//
// The collaborators are handed in rather than opened here, so that the
// collector is a protocol and not a place where stores are opened. The
// process-level wrapper below opens them from the environment.
export function createObservabilityCollector({
  hosted,
  authority,
  token,
  observability,
  measure,
  scope,
  hostId = 'collector-host',
  workId = COLLECTOR_WORK_ID,
  leaseMs = DEFAULT_COLLECTOR_LEASE_MS,
  intervalMs = DEFAULT_COLLECTOR_INTERVAL_MS,
  clock = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxSweeps = Infinity
} = {}) {
  if (!hosted || typeof hosted.claim !== 'function' || typeof hosted.renew !== 'function') deny('INVALID_COLLECTOR_HOSTED_STORE');
  if (!authority || typeof authority.verify !== 'function') deny('INVALID_COLLECTOR_AUTHORITY');
  if (typeof token !== 'string' || token.length === 0) deny('COLLECTOR_TOKEN_REQUIRED');
  if (!observability || typeof observability.record !== 'function') deny('INVALID_COLLECTOR_OBSERVABILITY');
  if (typeof measure !== 'function') deny('INVALID_COLLECTOR_MEASURE');
  if (!scope || typeof scope !== 'object' || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_COLLECTOR_SCOPE');
  if (!label(hostId)) deny('INVALID_COLLECTOR_HOST_ID');
  if (!integer(leaseMs, 100, 3600000)) deny('INVALID_COLLECTOR_LEASE');
  if (!integer(intervalMs, 1, 86400000)) deny('INVALID_COLLECTOR_INTERVAL');
  if (typeof clock !== 'function') deny('INVALID_COLLECTOR_CLOCK');
  if (typeof sleep !== 'function') deny('INVALID_COLLECTOR_SLEEP');
  if (maxSweeps !== Infinity && !integer(maxSweeps, 1, 1000000)) deny('INVALID_COLLECTOR_SWEEPS');

  // The tenant is derived from the verified principal and never from a
  // caller's label. A collector whose principal belongs to another tenant
  // cannot write into this tenant's objectives.
  const principal = authority.verify(token);
  const principalScope = scopeFromPrincipal(principal);
  if (principalScope.tenant !== scope.tenant) deny('COLLECTOR_TENANT_MISMATCH');

  let state = 'idle';
  let claim = null;
  let fence = 0;
  let sweeps = 0;
  let failures = 0;
  let last = null;
  let fencedOutReason = null;

  // Claim the collector work item for this tenant.
  //
  // A live lease is refused: somebody else is collecting and this host must
  // not write alongside it. The work item is submitted by the first
  // collector; a later one finds it already there and takes it over only
  // after the previous lease has expired.
  function acquire() {
    try {
      hosted.submit({ authority, token, workId, objective: 'Refresh the service objectives from the subsystems that own their facts' });
    } catch (error) {
      if (error?.message !== 'HOSTED_WORK_EXISTS') throw error;
    }
    const taken = hosted.claim({ authority, token, workId, hostId });
    claim = taken;
    fence = taken.fence;
    state = 'running';
    fencedOutReason = null;
    return taken;
  }

  // Renew the lease. This is the fence check: a collector whose renewal
  // failed has been replaced, and it must stop writing.
  function renew() {
    if (!claim) deny('COLLECTOR_NOT_CLAIMED');
    const renewed = hosted.renew({ authority, token, workId, claimId: claim.claimId, fence });
    fence = renewed.fence;
    return renewed;
  }

  // One sweep.
  //
  // The lease is renewed *before* anything is measured, so a collector that
  // has been fenced out never writes. The sweep never throws: a failed
  // sweep is counted and reported, because a collector that dies on the
  // first bad read is a collector that reports nothing from then on.
  async function sweep() {
    const at = clock();
    if (!claim) {
      const result = { at, state: 'not-claimed', reason: 'the collector has not claimed the work item', recorded: 0, unmeasured: 0 };
      last = result;
      return result;
    }
    try {
      renew();
    } catch (error) {
      // The fence is gone. This host no longer holds the work and must not
      // write into the objectives again.
      state = 'fenced-out';
      fencedOutReason = error?.message ?? 'the lease could not be renewed';
      claim = null;
      const result = { at, state: 'fenced-out', reason: fencedOutReason, recorded: 0, unmeasured: 0, fence };
      last = result;
      return result;
    }
    try {
      const measurementSet = await measure();
      const measurements = Array.isArray(measurementSet) ? measurementSet : measurementSet?.measurements;
      if (!Array.isArray(measurements)) deny('INVALID_COLLECTOR_MEASUREMENTS');
      // The stamp. Every measurement this collector writes names the host,
      // the work item and the fence that wrote it, so the store can later
      // say which writer was current.
      const stamp = { hostId, workId, fence, at };
      const stamped = {
        record: (sloId, value, options = {}) => observability.record(sloId, value, {
          detail: { ...(options.detail ?? {}), collector: stamp }
        })
      };
      const recorded = await recordSystemMeasurements(stamped, measurements);
      sweeps += 1;
      const result = {
        at,
        state: 'swept',
        reason: null,
        recorded: recorded.recorded.length,
        unmeasured: recorded.unmeasured.length,
        alerts: 0,
        fence
      };
      last = result;
      return result;
    } catch (error) {
      failures += 1;
      const result = {
        at,
        state: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        recorded: 0,
        unmeasured: 0,
        fence
      };
      last = result;
      return result;
    }
  }

  async function run({ count = 1 } = {}) {
    if (!integer(count, 1, 1000000)) deny('INVALID_COLLECTOR_SWEEPS');
    const results = [];
    for (let index = 0; index < count; index += 1) {
      results.push(await sweep());
      if (state === 'fenced-out') break;
      if (index < count - 1) await sleep(intervalMs);
    }
    return { schema: OBSERVABILITY_COLLECTOR_SCHEMA, sweeps: results.length, results, ...status() };
  }

  function status() {
    return {
      state,
      running: state === 'running',
      sweeps,
      failures,
      intervalMs,
      leaseMs,
      hostId,
      workId,
      fence,
      fencedOutReason,
      last
    };
  }

  return Object.freeze({ acquire, sweep, run, status, get claim() { return claim; } });
}

// The continuity audit.
//
// The fence is only worth something if the store can prove that no
// measurement was written by a writer that had already been replaced. The
// audit reads the measurements back with their stamps and reports every
// measurement whose fence is lower than the highest fence already recorded
// at that moment.
//
// The audit is deliberately a reader. It never deletes a stale measurement
// and never repairs the store: a write from a fenced-out writer is evidence
// that the fencing failed, and erasing it would erase the evidence.
export function auditCollectorContinuity(observability, { workId = COLLECTOR_WORK_ID, windowMs } = {}) {
  if (!observability || typeof observability.measurements !== 'function') deny('INVALID_COLLECTOR_OBSERVABILITY');
  const violations = [];
  const seen = [];
  for (const slo of observerObjectives(observability)) {
    const rows = observability.measurements(slo.id, {
      ...(windowMs ? { windowMs } : {}),
      limit: 10000,
      includeDetail: true
    });
    // The store returns newest first; the audit reads oldest first.
    const ordered = [...rows].sort((a, b) => a.seq - b.seq);
    let highest = 0;
    for (const row of ordered) {
      const stamp = row.detail?.collector;
      if (!stamp || stamp.workId !== workId) continue;
      if (typeof stamp.fence !== 'number' || !Number.isSafeInteger(stamp.fence)) {
        violations.push({ sloId: slo.id, seq: row.seq, at: row.at, reason: 'COLLECTOR_FENCE_UNREADABLE', fence: null, highestFence: highest });
        continue;
      }
      if (stamp.fence < highest) {
        violations.push({ sloId: slo.id, seq: row.seq, at: row.at, reason: 'STALE_FENCE_WRITE', fence: stamp.fence, highestFence: highest, hostId: stamp.hostId ?? null });
      }
      if (stamp.fence > highest) highest = stamp.fence;
      seen.push({ sloId: slo.id, seq: row.seq, at: row.at, fence: stamp.fence, hostId: stamp.hostId ?? null });
    }
  }
  return {
    schema: 'eternyx-collector-continuity-v1',
    workId,
    measurements: seen.length,
    highestFence: seen.reduce((a, item) => (item.fence > a ? item.fence : a), 0),
    violations,
    continuous: violations.length === 0
  };
}

// The objectives to audit. They are read from the observability store's own
// contract rather than from a second copy of the list, so the audit cannot
// fall behind the objectives it is auditing.
function observerObjectives(observability) {
  if (typeof observability.objectives === 'function') return observability.objectives();
  if (Array.isArray(observability.objectives)) return observability.objectives;
  deny('INVALID_COLLECTOR_OBSERVABILITY');
}

// The process-level collector.
//
// It opens the stores the operator configured and returns the collector
// bound to them. The observability store is opened with the scope the
// operator declared, and the tenant of the principal must match it.
export function openObservabilityCollector({
  env = process.env,
  scope = { actor: 'local-operator', tenant: 'local' },
  key = null,
  clock = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  intervalMs = DEFAULT_COLLECTOR_INTERVAL_MS,
  leaseMs = DEFAULT_COLLECTOR_LEASE_MS,
  hostId = 'collector-host',
  authority = null,
  token = null,
  hosted = null,
  observability = null
} = {}) {
  if (!scope || typeof scope !== 'object' || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_COLLECTOR_SCOPE');

  const hostedPath = env?.[ENV.hosted];
  if (!hosted && (typeof hostedPath !== 'string' || hostedPath.length === 0)) deny('COLLECTOR_HOSTED_STORE_REQUIRED');
  const keyHex = env?.[ENV.key];
  const rawToken = env?.[ENV.token];
  if (!authority && (typeof keyHex !== 'string' || keyHex.length === 0)) deny('COLLECTOR_KEY_REQUIRED');
  if (!token && (typeof rawToken !== 'string' || rawToken.length === 0)) deny('COLLECTOR_TOKEN_REQUIRED');
  if (!authority && !/^[0-9a-f]{64,}$/i.test(keyHex)) deny('INVALID_COLLECTOR_KEY');

  const resolvedAuthority = authority ?? createPrincipalAuthority({ key: Buffer.from(keyHex, 'hex'), clock });
  const resolvedToken = token ?? rawToken;
  const hostedStore = hosted ?? openHostedExecution(hostedPath, { clock, leaseMs });
  const observabilityPath = env?.[ENV.observability];
  const observabilityStore = observability ?? openObservability(observabilityPath, { mode: 'offline-rehearsal', scope, clock });
  const telemetry = openSystemTelemetry({ env, scope, key, clock });

  const collector = createObservabilityCollector({
    hosted: hostedStore,
    authority: resolvedAuthority,
    token: resolvedToken,
    observability: observabilityStore,
    measure: () => telemetry.measure(),
    scope,
    hostId,
    leaseMs,
    intervalMs,
    clock,
    sleep
  });

  return Object.freeze({
    ...collector,
    hosted: hostedStore,
    observability: observabilityStore,
    authority: resolvedAuthority,
    audit: (options = {}) => auditCollectorContinuity(observabilityStore, options),
    close() {
      try { hostedStore.close(); } catch { /* already closed */ }
      try { observabilityStore.close(); } catch { /* already closed */ }
    }
  });
}

export { createPrincipalAuthority, measureSystem };
