import {createFailureWatch} from './failure-watch.mjs';
import {openHostedObservability} from './hosted-observability.mjs';
import {openHostedFailureTrace} from './hosted-failure-trace.mjs';
import {openHostedWatchState} from './failure-watch-state.mjs';
import {measureHostedSystem} from './hosted-telemetry.mjs';
import {openEscalationPage} from './failure-watch-escalation.mjs';

export const FAILURE_WATCH_RUNTIME_SCHEMA = 'eternyx-failure-watch-runtime-v1';

const deny = code => { throw Error(code); };

// A store may close synchronously or asynchronously, and a close that throws
// must not hide the result of the run.
const settle = async closing => {
  try {
    await closing();
  } catch {
    /* a failed close must not rewrite what the run found */
  }
};

export async function runHostedFailureWatch({
  databaseUrl,
  target = 'rehearsal',
  scope,
  page,
  escalation = null,
  measure = null,
  intervalMs = 60000,
  maxSweeps = 1,
  clock = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  openObservability = openHostedObservability,
  openTraces = openHostedFailureTrace,
  openState = openHostedWatchState
} = {}) {
  if (typeof page !== 'function' && escalation === null) deny('INVALID_PAGE_FUNCTION');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 86400000) deny('INVALID_RUNTIME_INTERVAL');
  if (!Number.isSafeInteger(maxSweeps) || maxSweeps < 1 || maxSweeps > 1000000) deny('INVALID_RUNTIME_SWEEPS');

  const observability = await openObservability({databaseUrl, target, scope});
  const traces = await openTraces({databaseUrl, target, scope});
  const state = await openState({databaseUrl, target, scope});
  const client = observability.client ?? null;

  // The page route.
  //
  // A route is either supplied by the caller or opened here on the real
  // escalation surface, which owns the queue, the dedupe, the attempt
  // budget, the chain and the screening of the evidence. The surface's
  // queue is a local file; a hosted queue is a named boundary.
  let surface = null;
  let route = page;
  if (escalation !== null) {
    surface = openEscalationPage({
      path: escalation.path,
      mode: escalation.mode ?? 'local-rehearsal',
      scope: escalation.scope ?? scope,
      transport: escalation.transport ?? null,
      operatorKey: escalation.operatorKey ?? null,
      identity: escalation.identity ?? null,
      maxAttempts: escalation.maxAttempts ?? 5,
      backoffMs: escalation.backoffMs ?? 60000,
      clock,
      mandateId: escalation.mandateId ?? 'failure-watch'
    });
    route = surface.route.page;
  }

  const source = measure ?? (async () => {
    if (!client) throw Error('HOSTED_TELEMETRY_CLIENT_REQUIRED');
    return measureHostedSystem({client, scope, clock});
  });

  const watch = createFailureWatch({observability, traces, page: route, clock, state});
  const sweeps = [];
  let chain = {valid: null};
  let escalationChain = null;
  try {
    for (let index = 0; index < maxSweeps; index += 1) {
      const measurements = await source();
      const set = Array.isArray(measurements) ? measurements : measurements?.measurements;
      if (!Array.isArray(set)) deny('INVALID_RUNTIME_MEASUREMENTS');
      const sweep = await watch.sweep(set);
      sweeps.push({
        at: sweep.at,
        faults: sweep.faults,
        pages: sweep.pages,
        suppressed: sweep.suppressed,
        closed: sweep.closed,
        alerts: sweep.alerts.length
      });
      if (index + 1 < maxSweeps) await sleep(intervalMs);
    }
    chain = await observability.verify();
    if (surface !== null) escalationChain = surface.surface.verify();
  } finally {
    await settle(state.close());
    await settle(traces.close());
    await settle(observability.close());
    if (surface !== null) await settle(surface.close());
  }

  return {
    schema: FAILURE_WATCH_RUNTIME_SCHEMA,
    scope: {actor: scope.actor, tenant: scope.tenant},
    sweeps: sweeps.length,
    results: sweeps,
    chain,
    escalation: escalationChain
  };
}
