import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openHostedWatchState} from './failure-watch-state.mjs';
import {createFailureWatch} from './failure-watch.mjs';
import {openObservability} from './observability.mjs';
import {openFailureTrace} from './failure-trace.mjs';

export const HOSTED_WATCH_STATE_ACCEPTANCE_SCHEMA = 'eternyx-hosted-watch-state-acceptance-v1';

export async function runHostedWatchStateAcceptance({databaseUrl, target = 'rehearsal', open = openHostedWatchState} = {}) {
  const report = {
    schema: HOSTED_WATCH_STATE_ACCEPTANCE_SCHEMA,
    status: 'failed',
    checks: {
      stateWritten: false,
      stateReadBack: false,
      stateSurvivesANewStore: false,
      otherTenantSeesNothing: false,
      watchPagesOnce: false,
      secondWatchSuppressesThePage: false,
      stateClearedOnRecovery: false
    },
    reasons: [],
    hostedVerified: false,
    externalActions: false,
    whatThisDoesNotClose: 'What this does not close: the tenant claim is set by the operator and not derived from a signed token; the rehearsal database is not the canonical project; the observability store and the trace store in this acceptance are local rehearsals and not hosted; and P6 remains open.'
  };

  const dir = mkdtempSync(join(tmpdir(), 'eternyx-hosted-watch-'));
  const scope = {actor: 'acceptance-operator', tenant: 'acceptance-tenant'};
  const otherScope = {actor: 'other-operator', tenant: 'other-tenant'};
  const clock = (() => { let t = 1700000000000; return () => (t += 1000); })();
  const observability = openObservability(join(dir, 'observability.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  const traces = openFailureTrace(join(dir, 'traces.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  let state = null;
  let other = null;

  try {
    state = await open({databaseUrl, target, scope});
    report.externalActions = true;
    await state.put({
      sloId: 'audit.integrity',
      cause: 'AUDIT_CHAIN_BROKEN',
      state: 'paged',
      occurrences: 1,
      pagesSent: 1,
      attempts: 1,
      firstSeenAt: clock(),
      lastPagedAt: clock(),
      lastAttemptAt: clock(),
      nextAttemptAt: null,
      incidentId: null
    });
    report.checks.stateWritten = true;
    const read = await state.get({sloId: 'audit.integrity', cause: 'AUDIT_CHAIN_BROKEN'});
    report.checks.stateReadBack = read !== null && read.state === 'paged' && read.pagesSent === 1;

    const reopened = await open({databaseUrl, target, scope});
    try {
      const carried = await reopened.get({sloId: 'audit.integrity', cause: 'AUDIT_CHAIN_BROKEN'});
      report.checks.stateSurvivesANewStore = carried !== null && carried.pagesSent === 1;
    } finally {
      await reopened.close();
    }

    other = await open({databaseUrl, target, scope: otherScope});
    const foreign = await other.list();
    report.checks.otherTenantSeesNothing = foreign.every(record => record.sloId !== 'audit.integrity');

    await state.remove({sloId: 'audit.integrity', cause: 'AUDIT_CHAIN_BROKEN'});
    const cleared = await state.get({sloId: 'audit.integrity', cause: 'AUDIT_CHAIN_BROKEN'});
    report.checks.stateClearedOnRecovery = cleared === null;

    const pages = [];
    const page = async request => {
      pages.push(request);
      return {delivered: true, status: 200, reason: null};
    };
    const measurements = [{sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null}];
    const first = createFailureWatch({observability, traces, page, clock, state});
    const firstSweep = await first.sweep(measurements);
    report.checks.watchPagesOnce = firstSweep.pages.length === 1;
    const second = createFailureWatch({observability, traces, page, clock, state});
    const secondSweep = await second.sweep(measurements);
    report.checks.secondWatchSuppressesThePage = secondSweep.pages.length === 0 && secondSweep.suppressed.length === 1 && pages.length === 1;

    report.hostedVerified = Object.values(report.checks).every(value => value === true);
    report.status = report.hostedVerified ? 'passed' : 'failed';
  } catch (error) {
    report.reasons.push(error && error.message ? error.message : String(error));
  } finally {
    if (other) await other.close().catch(() => {});
    if (state) await state.close().catch(() => {});
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }

  return report;
}
