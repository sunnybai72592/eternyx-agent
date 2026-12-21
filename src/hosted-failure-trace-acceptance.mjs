import {randomUUID} from 'node:crypto';
import {openHostedFailureTrace} from './hosted-failure-trace.mjs';

export const HOSTED_FAILURE_TRACE_ACCEPTANCE_SCHEMA = 'eternyx-hosted-failure-trace-acceptance-v1';

export async function runHostedFailureTraceAcceptance({databaseUrl, target = 'rehearsal', open = openHostedFailureTrace} = {}) {
  const report = {
    schema: HOSTED_FAILURE_TRACE_ACCEPTANCE_SCHEMA,
    status: 'failed',
    checks: {
      spanOpened: false,
      spanEnded: false,
      traceReadable: false,
      chainVerified: false,
      otherTenantCannotRead: false,
      otherTenantCannotList: false,
      causeNamed: false
    },
    reasons: [],
    hostedVerified: false,
    externalActions: false,
    whatThisDoesNotClose: 'What this does not close: the tenant claim is set by the operator and not derived from a signed token; the rehearsal database is not the canonical project; the chain is not externally signed or anchored; tail truncation is not detected; and P6 remains open.'
  };

  let store = null;
  let other = null;
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const tenant = 'p6trace-' + suffix;
  const otherTenant = 'p6trace-other-' + suffix;
  const actor = 'acceptance-' + suffix;
  const traceId = 'trace-' + suffix;

  try {
    store = await open({databaseUrl, target, scope: {actor, tenant}});
    report.externalActions = true;
    const span = await store.begin({traceId, name: 'gateway', subsystem: 'inference'});
    report.checks.spanOpened = typeof span.spanId === 'string' && span.spanId.length > 0;
    const ended = await store.end(span.spanId, {status: 'error', errorCode: 'HOSTED_TRACE_ACCEPTANCE', detail: 'named failure'});
    report.checks.spanEnded = ended.status === 'error' && ended.errorCode === 'HOSTED_TRACE_ACCEPTANCE';
    const trace = await store.trace(traceId);
    report.checks.traceReadable = trace.spans.length === 1;
    report.checks.causeNamed = trace.rootCause !== null && trace.rootCause.code === 'HOSTED_TRACE_ACCEPTANCE';
    const verified = await store.verify();
    report.checks.chainVerified = verified.valid === true && verified.entries === 1 && verified.ends === 1;

    other = await open({databaseUrl, target, scope: {actor: 'other-' + suffix, tenant: otherTenant}});
    try {
      await other.trace(traceId);
    } catch (error) {
      report.checks.otherTenantCannotRead = error.message === 'TRACE_NOT_FOUND';
    }
    const listed = await other.traces();
    report.checks.otherTenantCannotList = listed.every(entry => entry.traceId !== traceId);

    report.hostedVerified = Object.values(report.checks).every(value => value === true);
    report.status = report.hostedVerified ? 'passed' : 'failed';
  } catch (error) {
    report.reasons.push(error && error.message ? error.message : String(error));
  } finally {
    if (other) await other.close().catch(() => {});
    if (store) await store.close().catch(() => {});
  }

  return report;
}
