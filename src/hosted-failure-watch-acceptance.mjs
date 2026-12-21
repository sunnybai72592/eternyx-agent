import {openHostedObservability} from './hosted-observability.mjs';
import {openHostedFailureTrace} from './hosted-failure-trace.mjs';
import {openHostedWatchState} from './failure-watch-state.mjs';
import {createFailureWatch} from './failure-watch.mjs';
import {measureHostedSystem} from './hosted-telemetry.mjs';

export const HOSTED_FAILURE_WATCH_ACCEPTANCE_SCHEMA = 'eternyx-hosted-failure-watch-acceptance-v1';

export async function runHostedFailureWatchAcceptance({
  databaseUrl,
  target = 'rehearsal',
  scope = {actor: 'acceptance-operator', tenant: 'acceptance-tenant'},
  openObservability = openHostedObservability,
  openTraces = openHostedFailureTrace,
  openState = openHostedWatchState
} = {}) {
  const report = {
    schema: HOSTED_FAILURE_WATCH_ACCEPTANCE_SCHEMA,
    status: 'failed',
    checks: {
      hostedMeasurementTaken: false,
      hostedFaultDeclaredAnIncident: false,
      pageRaisedWithTheCause: false,
      durableDedupeSuppressesTheSecondSweep: false,
      hostedTraceChainVerifies: false,
      hostedIncidentChainVerifies: false,
      hostedWatchStateRecorded: false,
      recoveredFaultClosedItsIncident: false
    },
    reasons: [],
    hostedVerified: false,
    externalActions: false,
    whatThisDoesNotClose: 'What this does not close: the tenant claim is set by the operator and not derived from a signed token; the rehearsal database is not the canonical project; the page goes to a stub route and not to a pager; the fault is recorded into the hosted store rather than caused by a real hosted failure; the supervised runtime and the hosted telemetry sources other than the lease remain named boundaries; and P6 remains open.'
  };

  let observability = null;
  let traces = null;
  let state = null;
  const pages = [];

  try {
    observability = await openObservability({databaseUrl, target, scope});
    traces = await openTraces({databaseUrl, target, scope});
    state = await openState({databaseUrl, target, scope});
    report.externalActions = true;

    const measured = await measureHostedSystem({client: observability.client, scope});
    const lease = measured.measurements.find(measurement => measurement.sloId === 'lease.exclusivity');
    report.checks.hostedMeasurementTaken = lease !== undefined && lease.state === 'measured';

    const watch = createFailureWatch({
      observability,
      traces,
      state,
      page: async request => {
        pages.push(request);
        return {delivered: true, status: 200, reason: null};
      }
    });

    const failing = measured.measurements.map(measurement => measurement.sloId === 'lease.exclusivity' ? {...measurement, value: 0, reason: 'LEASE_CHAIN_BROKEN'} : measurement);
    const first = await watch.sweep(failing);
    const paged = first.pages.find(page => page.sloId === 'lease.exclusivity');
    report.checks.hostedFaultDeclaredAnIncident = paged !== undefined && paged.incidentId !== undefined;
    report.checks.pageRaisedWithTheCause = paged !== undefined && paged.cause !== null && pages.length === 1;

    const second = await watch.sweep(failing);
    report.checks.durableDedupeSuppressesTheSecondSweep = second.pages.length === 0 && second.suppressed.length === 1;

    const records = await state.list();
    report.checks.hostedWatchStateRecorded = records.some(record => record.sloId === 'lease.exclusivity' && record.state === 'paged');

    const traceChain = await traces.verify();
    report.checks.hostedTraceChainVerifies = traceChain.valid === true;
    const incidentChain = await observability.verify();
    report.checks.hostedIncidentChainVerifies = incidentChain.valid === true;

    const healthy = measured.measurements.map(measurement => measurement.sloId === 'lease.exclusivity' ? {...measurement, value: 1, reason: null} : measurement);
    const recovered = await watch.sweep(healthy);
    report.checks.recoveredFaultClosedItsIncident = recovered.closed.length === 1 && recovered.closed[0].state === 'resolved';

    report.hostedVerified = Object.values(report.checks).every(value => value === true);
    report.status = report.hostedVerified ? 'passed' : 'failed';
  } catch (error) {
    report.reasons.push(error && error.message ? error.message : String(error));
  } finally {
    if (state) await state.close().catch(() => {});
    if (traces) await traces.close().catch(() => {});
    if (observability) await observability.close().catch(() => {});
  }

  return report;
}
