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
//
// The state of the watch is durable. What has been paged, how many attempts
// were made, when the next attempt is due and which incident belongs to the
// fault live in a state store, so a watch that restarts does not forget that
// it already paged and does not page the same fault again. A failed delivery
// is retried with a backoff, a fault that clears is closed and re-armed, and
// a cleared fault pages again the next time it breaks.
import { randomUUID } from 'node:crypto';
import { recordSystemMeasurements } from './system-telemetry.mjs';
import { sloById } from './observability.mjs';
import { createInMemoryWatchState } from './failure-watch-state.mjs';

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
  if (!Array.isArray(measurements)) deny('INVALID_MEASUREMENT_SET');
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
    if (typeof value !== 'number' || !Number.isFinite(value)) deny('INVALID_MEASUREMENT_VALUE');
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
//   * `state` — the durable store that remembers what was paged, how many
//     attempts were made and when the next attempt is due.
export function createFailureWatch({
  observability,
  traces,
  page,
  clock = Date.now,
  state = null,
  maxAttempts = 5,
  backoffMs = 60000,
  backoffMaxMs = 3600000,
  closeRecoveredIncidents = true,
  actor = 'failure-watch'
} = {}) {
  if (!observability || typeof observability.record !== 'function' || typeof observability.alerts !== 'function' || typeof observability.declare !== 'function') deny('INVALID_OBSERVABILITY_STORE');
  if (!traces || typeof traces.begin !== 'function' || typeof traces.end !== 'function') deny('INVALID_TRACE_STORE');
  if (typeof page !== 'function') deny('INVALID_PAGE_FUNCTION');
  if (typeof clock !== 'function') deny('INVALID_FAILURE_WATCH_CLOCK');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) deny('INVALID_WATCH_MAX_ATTEMPTS');
  if (!Number.isSafeInteger(backoffMs) || backoffMs < 1) deny('INVALID_WATCH_BACKOFF');
  if (!Number.isSafeInteger(backoffMaxMs) || backoffMaxMs < backoffMs) deny('INVALID_WATCH_BACKOFF');
  if (typeof actor !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(actor)) deny('INVALID_WATCH_ACTOR');

  const watchState = state ?? createInMemoryWatchState();
  if (typeof watchState.get !== 'function' || typeof watchState.put !== 'function' || typeof watchState.remove !== 'function' || typeof watchState.list !== 'function') deny('INVALID_WATCH_STATE_STORE');

  function severityFor(fault) {
    return fault.kind === 'breached' ? 'sev2' : 'sev3';
  }

  function titleFor(fault) {
    return fault.kind === 'breached'
      ? 'Objective ' + fault.sloId + ' is outside its target'
      : 'Objective ' + fault.sloId + ' stopped reporting';
  }

  // The wait before the next attempt. The first retry waits one backoff, the
  // next waits two, and the wait is capped, so a fault that stays broken does
  // not turn into a page every millisecond.
  function backoffFor(attempt) {
    const delay = backoffMs * Math.pow(2, Math.max(0, attempt - 1));
    return Math.min(backoffMaxMs, delay);
  }

  // Close an incident that belongs to a fault that has cleared.
  //
  // The incident is only closed when the objective it was declared against is
  // measurably back inside its target, because the observability store
  // refuses to close an incident on a stale signal and that refusal is the
  // right answer.
  async function closeIncident(incidentId) {
    if (!incidentId) return { state: 'no-incident', reason: 'NO_INCIDENT' };
    try {
      await observability.acknowledge(incidentId, { actor });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'ACKnowledge_FAILED';
      if (!reason.includes('INCIDENT_NOT_ACKNOWLEDGABLE')) return { state: 'not-closed', reason };
    }
    try {
      await observability.mitigate(incidentId, { actor });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'MITIGATE_FAILED';
      if (!reason.includes('INCIDENT_NOT_MITIGABLE')) return { state: 'not-closed', reason };
    }
    try {
      const resolved = await observability.resolve(incidentId, { actor });
      return { state: resolved.state, reason: null };
    } catch (error) {
      return { state: 'not-closed', reason: error instanceof Error ? error.message : 'RESOLVE_FAILED' };
    }
  }

  // One sweep: measure, record, and page for every fault that is not
  // already paged, is not waiting out a backoff and has not run out of
  // attempts.
  //
  // The causes are supplied by the caller because only the caller knows
  // which failure produced the measurement: the objective says that model
  // calls are failing, and only the model path can say that the provider
  // refused the connection.
  async function sweep(measurements, { causes = {} } = {}) {
    if (!Array.isArray(measurements)) deny('INVALID_MEASUREMENT_SET');
    const at = clock();
    const recorded = await recordSystemMeasurements(observability, measurements);
    const alerts = await observability.alerts();
    const classified = classifyObjectives(measurements);

    const faults = [
      ...classified.breached.map(fault => ({ ...fault, kind: 'breached' })),
      ...classified.silent.map(fault => ({ ...fault, kind: 'silent' }))
    ];

    const pages = [];
    const suppressed = [];
    const faultObjectives = new Set(faults.map(fault => fault.sloId));
    for (const fault of faults) {
      const cause = causes[fault.sloId] ?? {
        code: fault.kind === 'breached' ? 'OBJECTIVE_BREACHED' : 'SUBSYSTEM_SILENT',
        subsystem: fault.subsystem,
        detail: fault.kind === 'breached' ? null : fault.reason
      };
      const existing = await watchState.get({ sloId: fault.sloId, cause: cause.code });
      const occurrences = existing === null ? 1 : existing.occurrences + 1;

      if (existing !== null) {
        if (existing.state === 'paged') {
          suppressed.push({ sloId: fault.sloId, cause: cause.code, firstPagedAt: existing.lastPagedAt ?? existing.firstSeenAt, reason: 'already-paged' });
          await watchState.put({ ...existing, occurrences });
          continue;
        }
        if (existing.attempts >= maxAttempts) {
          suppressed.push({ sloId: fault.sloId, cause: cause.code, firstPagedAt: existing.lastPagedAt ?? existing.firstSeenAt, reason: 'attempts-exhausted' });
          await watchState.put({ ...existing, occurrences });
          continue;
        }
        if (existing.nextAttemptAt !== null && at < existing.nextAttemptAt) {
          suppressed.push({ sloId: fault.sloId, cause: cause.code, firstPagedAt: existing.lastPagedAt ?? existing.firstSeenAt, reason: 'backoff', nextAttemptAt: existing.nextAttemptAt });
          await watchState.put({ ...existing, occurrences });
          continue;
        }
      }

      const attempt = existing === null ? 1 : existing.attempts + 1;
      const traceId = 'trace-' + randomUUID();
      const measureSpan = await traces.begin({ traceId, name: 'objective.measure', subsystem: fault.subsystem });
      await traces.end(measureSpan.spanId, {
        status: 'error',
        errorCode: cause.code,
        detail: cause.detail === null || cause.detail === undefined ? null : String(cause.detail).slice(0, 256)
      });

      let incident = null;
      if (existing !== null && existing.incidentId !== null) {
        try {
          const found = await observability.incident(existing.incidentId);
          incident = { id: found.id, title: found.title, severity: found.severity, sloId: found.slo_id, state: found.state };
        } catch {
          incident = null;
        }
      }
      if (incident === null) {
        incident = await observability.declare({
          title: titleFor(fault),
          severity: severityFor(fault),
          sloId: fault.sloId
        });
      }

      const alertSpan = await traces.begin({ traceId, name: 'observability.alert', subsystem: 'observability' });
      const alert = alerts.find(candidate => candidate.sloId === fault.sloId) ?? null;
      await traces.end(alertSpan.spanId, { status: 'ok', detail: alert === null ? 'NO_SERVICE_LEVEL_ALERT' : alert.reason });

      const pageSpan = await traces.begin({ traceId, name: 'page.deliver', subsystem: 'channel-delivery' });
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
          attempt,
          measurement: { value: fault.value ?? null, target: fault.target ?? null, reason: fault.reason ?? null }
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : 'PAGE_THREW';
      }
      const delivered = failure === null && delivery !== null && delivery.delivered === true;
      await traces.end(pageSpan.spanId, { status: delivered ? 'ok' : 'error', errorCode: delivered ? null : (failure ?? delivery?.reason ?? 'PAGE_NOT_DELIVERED') });

      await watchState.put({
        sloId: fault.sloId,
        cause: cause.code,
        state: delivered ? 'paged' : 'firing',
        occurrences,
        pagesSent: (existing?.pagesSent ?? 0) + (delivered ? 1 : 0),
        attempts: attempt,
        firstSeenAt: existing?.firstSeenAt ?? at,
        lastPagedAt: delivered ? at : (existing?.lastPagedAt ?? null),
        lastAttemptAt: at,
        nextAttemptAt: delivered ? null : at + backoffFor(attempt),
        incidentId: incident.id
      });

      pages.push({
        sloId: fault.sloId,
        kind: fault.kind,
        cause: cause.code,
        traceId,
        incidentId: incident.id,
        severity: incident.severity,
        delivered,
        attempt,
        reason: delivered ? null : (failure ?? delivery?.reason ?? 'PAGE_NOT_DELIVERED'),
        channelStatus: delivery?.status ?? null
      });
    }

    // A fault that cleared is closed and re-armed: its state is forgotten, so
    // the next time the objective breaks it is paged again, and the incident
    // that belonged to it is closed.
    const closed = [];
    const recovered = new Set([...classified.healthy.map(entry => entry.sloId), ...classified.idle.map(entry => entry.sloId)]);
    for (const record of await watchState.list()) {
      if (faultObjectives.has(record.sloId)) continue;
      if (!recovered.has(record.sloId)) continue;
      const outcome = closeRecoveredIncidents ? await closeIncident(record.incidentId) : { state: 'not-closed', reason: 'CLOSURE_DISABLED' };
      await watchState.remove({ sloId: record.sloId, cause: record.cause });
      closed.push({ sloId: record.sloId, cause: record.cause, incidentId: record.incidentId, state: outcome.state, reason: outcome.reason });
    }

    return {
      schema: FAILURE_WATCH_SCHEMA,
      at,
      recorded: recorded.recorded,
      unmeasured: recorded.unmeasured,
      alerts,
      faults: faults.map(fault => ({ sloId: fault.sloId, kind: fault.kind, subsystem: fault.subsystem })),
      pages,
      suppressed,
      closed
    };
  }

  async function status() {
    const records = await watchState.list();
    return {
      paged: records
        .filter(record => record.state === 'paged')
        .map(record => ({ key: record.sloId + '|' + record.cause, at: record.lastPagedAt })),
      firing: records
        .filter(record => record.state === 'firing')
        .map(record => ({ key: record.sloId + '|' + record.cause, attempts: record.attempts, nextAttemptAt: record.nextAttemptAt }))
    };
  }

  return Object.freeze({ sweep, status });
}
