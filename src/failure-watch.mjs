// The failure watch.
//
// The observability store knows when a service level is breached and it
// raises an alert. It deliberately says nothing about an objective it could
// not measure: a system that alerts on silence is a system nobody reads.
//
// That rule is right for a service level and wrong for a watch. A subsystem
// that was configured and is now unreadable is not "no news" — it is the
// loudest thing on the platform, because the objective it carried is no
// longer being reported at all. An operator at three in the morning needs to
// know that the database stopped answering, and an objective that quietly
// stops reporting is exactly the failure nobody hears about.
//
// So the watch is a second layer, and it has two jobs:
//
//   * **a breach is a page** — an objective measured outside its target
//     raises a critical alert, and the watch turns that alert into a page
//     with the cause attached.
//   * **a silence is a page too** — an objective whose store was configured
//     and cannot now be read is a fault, and it is paged with the reason the
//     telemetry gave for not measuring it. A subsystem nobody configured is
//     not a fault: paging for work that was never set up is how a watch
//     becomes noise.
//
// Every page carries a trace id. The trace is the reason the page can say
// what broke instead of only that something did.
import { randomUUID } from 'node:crypto';
import { recordSystemMeasurements } from './system-telemetry.mjs';
import { sloById } from './observability.mjs';

export const FAILURE_WATCH_SCHEMA = 'eternyx-failure-watch-v1';

const deny = code => { throw Error(code); };

// A subsystem that was never configured is silence that nobody asked for.
const UNCONFIGURED = 'the store is not configured';

// Silence that means "nothing has happened yet" is not a fault either: a
// lease that has never been acquired is a quiet system, not a broken one.
const IDLE = new Set([
  'the lease has never been acquired',
  'no model call has reached a transport yet'
]);

// Split a measurement set into what is broken, what is quiet and what is
// well.
//
// A measurement set covers every objective the system declares, so the
// classification always covers the whole contract and never quietly omits
// one.
export function classifyObjectives(measurements) {
  if (!Array.isArray(measurements)) deny('INVALID_TEASUREMENT_SET');
  const breached = [];
  const silent = [];
  const healthy = [];
  const idle = [];
  for (const measurement of measurements) {
    const slo = sloById(measurement.sloId);
    if (measurement.state === 'unmeasured') {
      if (measurement.reason === UNCONFIGURED) continue;
      if (IDLE.has(measurement.reason)) { idle.push({ sloId: slo.id, subsystem: slo.subsystem, reason: measurement.reason }); continue; }
      silent.push({ sloId: slo.id, subsystem: slo.subsystem, reason: measurement.reason });
      continue;
    }
    const value = measurement.value;
    if (typeof value !== 'number' || !Number.isFinite(value)) deny('INVALID_TEASUREMENT_VALUE');
    const ok = slo.comparator === 'at-least' ? value >= slo.target : value <= slo.target;
    if (ok) healthy.push({ sloId: slo.id, subsystem: slo.subsystem, value });
    else breached.push({ sloId: slo.id, subsystem: slo.subsystem, value, target: slo.target, comparator: slo.comparator });
  }
  return { breached, silent, healthy, idle };
}

// The watch.
//
// The pieces are injected, so the same watch runs against a rehearsal store
// on a laptop and against the real stores in a deployment:
//
//   * `observability` — the store the measurements are recorded into and the
//     incidents are declared in.
//   * `traces` — the durable trace store the spans are written to.
//   * `page` — the function that puts the page in front of a human. It
//     receives the incident, the cause and the trace id, and returns what
//     happened to the page.
export function createFailureWatch({ observability, traces, page, clock = Date.now } = {}) {
  if (!observability || typeof observability.record !== 'function' || typeof observability.alerts !== 'function' || typeof observability.declare !== 'function') deny('INVALID_OBSERVABILITY_STORE');
  if (!traces || typeof traces.begin !== 'function' || typeof traces.end !== 'function') deny('INVALID_TRACE_STORE');
  if (typeof page !== 'function') deny('INVALID_PAGE_FUNCTION');
  if (typeof clock !== 'function') deny('INVALID_FAILURE_WATCH_CLOCK');

  // What has already been paged. A watch that sweeps every minute must not
  // send the same page every minute, so a fault is paged once and the
  // repeats are counted rather than sent.
  const paged = new Map();

  function severityFor(fault) {
    return fault.kind === 'breached' ? 'sev2' : 'sev3';
  }

  function titleFor(fault) {
    return fault.kind === 'breached'
      ? 'Objective ' + fault.sloId + ' is outside its target'
      : 'Objective ' + fault.sloId + ' stopped reporting';
  }

  // One sweep: measure, record, and page for every fault that is not
  // already paged.
  //
  // The causes are supplied by the caller because only the caller knows
  // which failure produced the measurement: the objective says that model
  // calls are failing, and only the model path can say that the provider
  // refused the connection.
  async function sweep(measurements, { causes = {} } = {}) {
    if (!Array.isArray(measurements)) deny('INVALID_TEASUREMENT_SET');
    const at = clock();
    const recorded = recordSystemMeasurements(observability, measurements);
    const alerts = observability.alerts();
    const classified = classifyObjectives(measurements);

    const faults = [
      ...classified.breached.map(fault => ({ ...fault, kind: 'breached' })),
      ...classified.silent.map(fault => ({ ...fault, kind: 'silent' }))
    ];

    const pages = [];
    const suppressed = [];
    for (const fault of faults) {
      const cause = causes[fault.sloId] ?? {
        code: fault.kind === 'breached' ? 'OBJECTIVE_BREACHED' : 'SUBSYSTEM_SILENT',
        subsystem: fault.subsystem,
        detail: fault.kind === 'breached' ? null : fault.reason
      };
      const key = fault.sloId + '|' + cause.code;
      if (paged.has(key)) {
        suppressed.push({ sloId: fault.sloId, cause: cause.code, firstPagedAt: paged.get(key) });
        continue;
      }

      const traceId = 'trace-' + randomUUID();
      const measureSpan = traces.begin({ traceId, name: 'objective.measure', subsystem: fault.subsystem });
      traces.end(measureSpan.spanId, {
        status: 'error',
        errorCode: cause.code,
        detail: cause.detail === null || cause.detail === undefined ? null : String(cause.detail).slice(0, 256)
      });

      const incident = observability.declare({
        title: titleFor(fault),
        severity: severityFor(fault),
        sloId: fault.sloId
      });

      const alertSpan = traces.begin({ traceId, name: 'observability.alert', subsystem: 'observability' });
      const alert = alerts.find(candidate => candidate.sloId === fault.sloId) ?? null;
      traces.end(alertSpan.spanId, { status: 'ok', detail: alert === null ? 'NO_SERVICE_LEVEL_ALERT' : alert.reason });

      const pageSpan = traces.begin({ traceId, name: 'page.deliver', subsystem: 'channel-delivery' });
      let delivery = null;
      let failure = null;
      try {
        delivery = await page({
          incident,
          sloId: fault.sloId,
          severity: incident.severity,
          kind: fault.kind,
          cause,
          traceId,
          measurement: { value: fault.value ?? null, target: fault.target ?? null, reason: fault.reason ?? null }
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : 'PAGE_THREW';
      }
      const delivered = failure === null && delivery !== null && delivery.delivered === true;
      traces.end(pageSpan.spanId, { status: delivered ? 'ok' : 'error', errorCode: delivered ? null : (failure ?? delivery?.reason ?? 'PAGE_NOT_DELIVERED') });

      paged.set(key, at);
      pages.push({
        sloId: fault.sloId,
        kind: fault.kind,
        cause: cause.code,
        traceId,
        incidentId: incident.id,
        severity: incident.severity,
        delivered,
        reason: delivered ? null : (failure ?? delivery?.reason ?? 'PAGE_NOT_DELIVERED'),
        channelStatus: delivery?.status ?? null
      });
    }

    return {
      schema: FAILURE_WATCH_SCHEMA,
      at,
      recorded: recorded.recorded,
      unmeasured: recorded.unmeasured,
      alerts,
      faults: faults.map(fault => ({ sloId: fault.sloId, kind: fault.kind, subsystem: fault.subsystem })),
      pages,
      suppressed
    };
  }

  function status() {
    return { paged: [...paged.entries()].map(([key, at]) => ({ key, at })) };
  }

  return Object.freeze({ sweep, status });
}
