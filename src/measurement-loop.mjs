import { openSystemTelemetry } from './system-telemetry.mjs';

// The measurement loop.
//
// Phase U made each objective a derivation from the store that owns the facts
// behind it. That made the numbers the system's own, but it left the second
// half of the problem untouched: nothing was keeping them current. A store
// that holds one measurement from yesterday and a store that holds a
// measurement from a second ago were indistinguishable, because both said
// "within objective". A system that had stopped reporting looked exactly
// like a system that was reporting perfectly, and the alert list stayed
// silent about it.
//
// This loop closes that gap. It sweeps the telemetry on an interval and
// records what it finds, so the objectives in the store stay current, and it
// is deliberately boring about failure: a sweep that throws is a failed
// sweep that is counted and reported, never an exception that takes the
// loop down. The failure is visible in the store anyway, because a failed
// sweep means the objectives stop being refreshed and the store's freshness
// rule turns them stale.
//
// The loop never invents a measurement. It records what the telemetry
// derived and nothing else, and it never records a placeholder for an
// objective it could not measure, so the silence stays silence.
const deny = code => { throw Error(code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

export const MEASUREMENT_LOOP_SCHEMA = 'eternyx-measurement-loop-v1';

export function createMeasurementLoop({
  measure,
  record,
  intervalMs = 60000,
  clock = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxSweeps = Infinity
} = {}) {
  if (typeof measure !== 'function') deny('INVALID_MEASUREMENT_SOURCE');
  if (typeof record !== 'function') deny('INVALID_MEASUREMENT_RECORDER');
  if (!integer(intervalMs, 1, 86400000)) deny('INVALID_MEASUREMENT_INTERVAL');
  if (typeof clock !== 'function') deny('INVALID_MEASUREMENT_CLOCK');
  if (typeof sleep !== 'function') deny('INVALID_MEASUREMENT_SLEEP');
  if (maxSweeps !== Infinity && !integer(maxSweeps, 1, 1000000)) deny('INVALID_MEASUREMENT_SWEEPS');

  let running = false;
  let sweeps = 0;
  let failures = 0;
  let last = null;

  // One sweep. It never throws: the caller is told what happened and decides
  // what to do, because a measurement loop that dies on the first bad sweep
  // is a loop that reports nothing from then on.
  async function sweep() {
    const at = clock();
    try {
      const measurements = await measure();
      const recorded = await record(measurements);
      const result = {
        at,
        state: 'swept',
        reason: null,
        recorded: recorded?.recorded?.length ?? 0,
        unmeasured: recorded?.unmeasured?.length ?? 0,
        alerts: recorded?.alerts?.length ?? 0
      };
      sweeps += 1;
      last = result;
      return result;
    } catch (error) {
      const result = {
        at,
        state: 'failed',
        reason: error instanceof Error ? error.message : String(error),
        recorded: 0,
        unmeasured: 0,
        alerts: 0
      };
      sweeps += 1;
      failures += 1;
      last = result;
      return result;
    }
  }

  async function loop() {
    while (running && sweeps < maxSweeps) {
      await sleep(intervalMs);
      if (!running) break;
      await sweep();
    }
    running = false;
  }

  function start() {
    if (running) return { state: 'already-running', ...status() };
    running = true;
    void loop();
    return { state: 'started', ...status() };
  }

  function stop() {
    if (!running) return { state: 'not-running', ...status() };
    running = false;
    return { state: 'stopped', ...status() };
  }

  // A bounded run, for an operator who wants the loop to run now and stop.
  async function run({ count = 1 } = {}) {
    if (!integer(count, 1, 1000000)) deny('INVALID_MEASUREMENT_SWEEPS');
    const results = [];
    for (let index = 0; index < count; index += 1) {
      results.push(await sweep());
      if (index < count - 1) await sleep(intervalMs);
    }
    return { schema: MEASUREMENT_LOOP_SCHEMA, sweeps: results.length, results, ...status() };
  }

  function status() {
    return {
      running,
      sweeps,
      failures,
      intervalMs,
      last
    };
  }

  return Object.freeze({ sweep, start, stop, run, status });
}

// The operator's loop over the real stores. It is the same loop with the
// telemetry's measure and record plugged in, so there is no second
// implementation of "what a measurement is".
export function openMeasurementLoop({ env = process.env, scope = { actor: 'local-operator', tenant: 'local' }, key = null, clock = Date.now, intervalMs = 60000, sleep } = {}) {
  const telemetry = openSystemTelemetry({ env, scope, key, clock });
  const loop = createMeasurementLoop({
    measure: () => telemetry.measure(),
    record: measurements => telemetry.record(measurements),
    intervalMs,
    clock,
    ...(sleep ? { sleep } : {})
  });
  return loop;
}
