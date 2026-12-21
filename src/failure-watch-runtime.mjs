import {createFailureWatch} from './failure-watch.mjs';
import {openHostedObservability} from './hosted-observability.mjs';
import {openHostedFailureTrace} from './hosted-failure-trace.mjs';
import {openHostedWatchState} from './failure-watch-state.mjs';
import {measureHostedSystem} from './hosted-telemetry.mjs';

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
  measure = null,
  intervalMs = 60000,
  maxSweeps = 1,
  clock = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  openObservability = openHostedObservability,
  openTraces = openHostedFailureTrace,
  openState = openHostedWatchState
} = {}) {
  if (typeof page !== 'function') deny('INVALID_PAGE_FUNCTION');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 86400000) deny('INVALID_RUNTIME_INTERVAL');
  if (!Number.isSafeInteger(maxSweeps) || maxSweeps < 1 || maxSweeps > 1000000) deny('INVALID_RUNTIME_SWEEPS');

  const observability = await openObservability({databaseUrl, target, scope});
  const traces = await openTraces({databaseUrl, target, scope});
  const state = await openState({databaseUrl, target, scope});
  const client = observability.client ?? null;

  const source = measure ?? (async () => {
    if (!client) throw Error('HOSTED_TELEMETRY_CLIENT_REQUIRED');
    return measureHostedSystem({client, scope, clock});
  });

  const watch = createFailureWatch({observability, traces, page, clock, state});
  const sweeps = [];
  let chain = {valid: null};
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
  } finally {
    await settle(state.close());
    await settle(traces.close());
    await settle(observability.close());
  }

  return {
    schema: FAILURE_WATCH_RUNTIME_SCHEMA,
    scope: {actor: scope.actor, tenant: scope.tenant},
    sweeps: sweeps.length,
    results: sweeps,
    chain
  };
}
