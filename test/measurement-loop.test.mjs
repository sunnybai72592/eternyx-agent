import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {openCostLedger} from '../src/cost-ledger.mjs';
import {openHostedLease} from '../src/hosted-lease.mjs';
import {openInferenceGateway} from '../src/inference-gateway.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openObservability, SLOS} from '../src/observability.mjs';
import {createMeasurementLoop, openMeasurementLoop} from '../src/measurement-loop.mjs';
import {measureSystem, recordSystemMeasurements} from '../src/system-telemetry.mjs';

const scope = {actor: 'owner', tenant: 'local'};
const key = Buffer.alloc(32, 7);
const digest = 'a'.repeat(64);
const graph = {objective: 'Reviewed total', tasks: [{id: 'a', tool: 'math.sum', input: {values: [2, 3]}, dependsOn: []}]};

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-measurement-loop-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return {
    dir,
    queue: join(dir, 'queue.sqlite'),
    gateway: join(dir, 'gateway.sqlite'),
    lease: join(dir, 'lease.sqlite'),
    ledger: join(dir, 'ledger.sqlite'),
    observability: join(dir, 'observability.sqlite')
  };
}

function env(p) {
  return {
    ETERNYX_QUEUE_PATH: p.queue,
    ETERNYX_INFERENCE_GATEWAY_PATH: p.gateway,
    ETERNYX_HOSTED_LEASE_PATH: p.lease,
    ETERNYX_COST_LEDGER_PATH: p.ledger,
    ETERNYX_OBSERVABILITY_PATH: p.observability
  };
}

async function seed(p) {
  const queue = openObjectiveQueue(p.queue, {mode: 'local-rehearsal'});
  const q = queue.scope(scope);
  const submitted = q.submit({eventId: 'objective-1', priority: 1, graph});
  q.approve({id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash});
  await q.dispatchNext();
  queue.close();

  const gateway = openInferenceGateway(p.gateway, {mode: 'offline-review', scope});
  gateway.registerTransport({id: 'local-1', provider: 'ollama', model: 'qwen2.5:1.5b', digest, locality: 'local', costMicroUsd: 0, adapter: {complete: async () => ({text: 'ok', toolCalls: []})}});
  gateway.route('chat', 'local-1');
  await gateway.complete({purpose: 'chat', sensitivity: 'public', payload: {a: 1}, maxTokens: 256, callCostMicroUsd: 0});
  gateway.close();

  const lease = openHostedLease(p.lease, {mode: 'local-rehearsal'});
  lease.acquire('mission', 'host-a', 60000);
  lease.close();

  const ledger = openCostLedger(p.ledger);
  ledger.openMission(scope, 'mission-1', 1000);
  ledger.close();
}

test('one sweep measures the system and records what it derived', async t => {
  const p = workspace(t);
  await seed(p);
  const observability = openObservability(p.observability, {mode: 'offline-rehearsal', scope});
  try {
    const loop = createMeasurementLoop({
      measure: () => measureSystem({env: env(p), scope, key}),
      record: report => recordSystemMeasurements(observability, report.measurements)
    });
    const result = await loop.sweep();
    assert.equal(result.state, 'swept');
    assert.equal(result.recorded, 5);
    assert.equal(result.unmeasured, 1);
    for (const slo of SLOS.filter(s => s.id !== 'audit.integrity')) {
      assert.equal(observability.budget(slo.id).state, 'within-objective');
    }
    assert.equal(observability.budget('audit.integrity').state, 'unmeasured');
    assert.deepEqual(observability.alerts(), []);
    assert.equal(loop.status().sweeps, 1);
    assert.equal(loop.status().failures, 0);
  } finally {
    observability.close();
  }
});

test('a sweep that throws is a failed sweep, not a dead loop', async t => {
  const p = workspace(t);
  await seed(p);
  let calls = 0;
  const loop = createMeasurementLoop({
    measure: () => {
      calls += 1;
      if (calls === 1) throw Error('the store could not be read');
      return {measurements: []};
    },
    record: () => ({recorded: [], unmeasured: []})
  });
  const failed = await loop.sweep();
  assert.equal(failed.state, 'failed');
  assert.match(failed.reason, /could not be read/);
  assert.equal(loop.status().failures, 1);
  // The next sweep still runs: a loop that dies on the first bad sweep
  // reports nothing from then on.
  const recovered = await loop.sweep();
  assert.equal(recovered.state, 'swept');
  assert.equal(loop.status().sweeps, 2);
  assert.equal(loop.status().failures, 1);
});

test('a bounded run sweeps the requested number of times', async t => {
  const p = workspace(t);
  await seed(p);
  let sweeps = 0;
  const waits = [];
  const loop = createMeasurementLoop({
    measure: () => ({measurements: []}),
    record: () => {
      sweeps += 1;
      return {recorded: [], unmeasured: []};
    },
    intervalMs: 1000,
    sleep: async ms => { waits.push(ms); }
  });
  const run = await loop.run({count: 3});
  assert.equal(run.sweeps, 3);
  assert.equal(sweeps, 3);
  assert.deepEqual(waits, [1000, 1000]);
  assert.equal(loop.status().sweeps, 3);
});

test('the loop stops when it is told to stop', async t => {
  const p = workspace(t);
  await seed(p);
  let sweeps = 0;
  let release = null;
  const loop = createMeasurementLoop({
    measure: () => ({measurements: []}),
    record: () => { sweeps += 1; return {recorded: [], unmeasured: []}; },
    intervalMs: 1,
    sleep: () => new Promise(resolve => { release = resolve; })
  });
  loop.start();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(loop.status().running, true);
  loop.stop();
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(loop.status().running, false);
  assert.equal(sweeps, 0);
});

test('the loop refuses an interval, a clock and a source it cannot use', () => {
  assert.throws(() => createMeasurementLoop({measure: null, record: () => {}}), /INVALID_MEASUREMENT_SOURCE/);
  assert.throws(() => createMeasurementLoop({measure: () => ({}), record: null}), /INVALID_MEASUREMENT_RECORDER/);
  assert.throws(() => createMeasurementLoop({measure: () => ({}), record: () => {}, intervalMs: 0}), /INVALID_MEASUREMENT_INTERVAL/);
  assert.throws(() => createMeasurementLoop({measure: () => ({}), record: () => {}, clock: 'now'}), /INVALID_MEASUREMENT_CLOCK/);
  assert.throws(() => createMeasurementLoop({measure: () => ({}), record: () => {}, sleep: 'later'}), /INVALID_MEASUREMENT_SLEEP/);
});

test('the operator loop sweeps the real stores', async t => {
  const p = workspace(t);
  await seed(p);
  const loop = openMeasurementLoop({env: env(p), scope, key, intervalMs: 1000, sleep: async () => {}});
  const result = await loop.run({count: 1});
  assert.equal(result.sweeps, 1);
  assert.equal(result.results[0].state, 'swept');
  assert.equal(result.results[0].recorded, 5);
  const observability = openObservability(p.observability, {mode: 'offline-rehearsal', scope});
  try {
    assert.equal(observability.budget('mission.success-rate').state, 'within-objective');
  } finally {
    observability.close();
  }
});
