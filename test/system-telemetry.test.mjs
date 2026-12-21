import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {openAuditChain} from '../src/audit-chain.mjs';
import {openHostedLease} from '../src/hosted-lease.mjs';
import {openInferenceGateway} from '../src/inference-gateway.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openObservability, SLOS} from '../src/observability.mjs';
import {measureSystem, recordSystemMeasurements, openSystemTelemetry} from '../src/system-telemetry.mjs';

const scope = {actor: 'owner', tenant: 'local'};
const key = Buffer.alloc(32, 7);
const digest = 'a'.repeat(64);
const graph = {objective: 'Independent reviewed sums', tasks: [{id: 'a', tool: 'math.sum', input: {values: [2, 3]}, dependsOn: []}]};

function paths(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-telemetry-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return {
    dir,
    queue: join(dir, 'queue.sqlite'),
    gateway: join(dir, 'gateway.sqlite'),
    lease: join(dir, 'lease.sqlite'),
    audit: join(dir, 'audit.sqlite'),
    observability: join(dir, 'observability.sqlite')
  };
}

function env(p, keys = ['queue', 'gateway', 'lease', 'audit', 'observability']) {
  const map = {
    queue: 'ETERNYX_QUEUE_PATH',
    gateway: 'ETERNYX_INFERENCE_GATEWAY_PATH',
    lease: 'ETERNYX_HOSTED_LEASE_PATH',
    audit: 'ETERNYX_AUDIT_CHAIN_PATH',
    observability: 'ETERNYX_OBSERVABILITY_PATH'
  };
  const out = {};
  for (const name of keys) out[map[name]] = p[name];
  return out;
}

// A healthy system: one completed objective, one settled model call, one
// lease acquisition and one audited event.
async function seed(p, { fail = false, call = true, dispatch = true } = {}) {
  const queue = openObjectiveQueue(p.queue, {mode: 'local-rehearsal'});
  const q = queue.scope(scope);
  const submitted = q.submit({eventId: 'objective-1', priority: 1, graph});
  q.approve({id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash});
  if (fail) {
    const claim = q.claimNext(submitted.id);
    q.failAttempt({id: claim.id, token: claim.token, error: 'OBJECTIVE_WORKER_FAILED'});
  } else if (dispatch) {
    await q.dispatchNext();
  }
  queue.close();

  const gateway = openInferenceGateway(p.gateway, {mode: 'offline-review', scope});
  gateway.registerTransport({id: 'local-1', provider: 'ollama', model: 'qwen2.5:1.5b', digest, locality: 'local', costMicroUsd: 0, adapter: {complete: async () => ({text: 'ok', toolCalls: []})}});
  gateway.route('chat', 'local-1');
  if (call) {
    await gateway.complete({purpose: 'chat', sensitivity: 'public', payload: {a: 1}, maxTokens: 256, callCostMicroUsd: 0});
  }
  gateway.close();

  const lease = openHostedLease(p.lease, {mode: 'local-rehearsal'});
  lease.acquire('mission', 'host-a', 60000);
  lease.close();

  const audit = openAuditChain(p.audit, {key});
  audit.append(scope, 'mission.finished', {objectiveId: submitted.id});
  audit.close();
}

function byId(report, sloId) {
  const found = report.measurements.find(m => m.sloId === sloId);
  assert.ok(found, 'the measurement for ' + sloId + ' is missing');
  return found;
}

test('every objective is derived from the store that owns its facts', async t => {
  const p = paths(t);
  await seed(p);
  const report = measureSystem({env: env(p), scope, key});
  assert.equal(report.schema, 'eternyx-system-telemetry-v1');
  assert.deepEqual(report.objectives, SLOS.map(slo => slo.id));
  assert.equal(report.measurements.length, SLOS.length);
  for (const measurement of report.measurements) {
    assert.equal(measurement.state, 'measured', measurement.sloId + ' was not measured: ' + measurement.reason);
    assert.equal(typeof measurement.value, 'number');
  }
  assert.equal(byId(report, 'mission.success-rate').value, 1);
  assert.equal(byId(report, 'mission.success-rate').detail.completed, 1);
  assert.equal(byId(report, 'inference.availability').value, 1);
  assert.equal(byId(report, 'lease.exclusivity').value, 1);
  assert.equal(byId(report, 'audit.integrity').value, 1);
  assert.equal(byId(report, 'budget.daily-ceiling').value, 1);
  const latency = byId(report, 'queue.dispatch-latency');
  assert.equal(latency.value, latency.detail.worstMs);
  assert.ok(latency.value >= 0 && latency.value <= 86400000);
});

test('a subsystem that cannot be read is unmeasured with a reason, and never a value', async t => {
  const p = paths(t);
  await seed(p);
  const report = measureSystem({env: env(p, ['queue']), scope, key});
  for (const sloId of ['inference.availability', 'lease.exclusivity', 'audit.integrity', 'budget.daily-ceiling']) {
    const measurement = byId(report, sloId);
    assert.equal(measurement.state, 'unmeasured');
    assert.equal(measurement.value, null);
    assert.ok(typeof measurement.reason === 'string' && measurement.reason.length > 0);
  }
  // The queue's own objectives are still measured: the report covers the
  // whole contract and never quietly omits one.
  assert.equal(byId(report, 'mission.success-rate').state, 'measured');
});

test('a store that is configured but absent is a fact, not a measurement', async t => {
  const p = paths(t);
  await seed(p);
  const missing = {...env(p)};
  missing.ETERNYX_HOSTED_LEASE_PATH = join(p.dir, 'not-there.sqlite');
  const report = measureSystem({env: missing, scope, key});
  const lease = byId(report, 'lease.exclusivity');
  assert.equal(lease.state, 'unmeasured');
  assert.match(lease.reason, /not present on disk/);
});

test('a scope the gateway was not opened for is unmeasured, not a zero', async t => {
  const p = paths(t);
  await seed(p);
  const other = {actor: 'someone-else', tenant: 'local'};
  const report = measureSystem({env: env(p), scope: other, key});
  const gateway = byId(report, 'inference.availability');
  assert.equal(gateway.state, 'unmeasured');
  assert.equal(gateway.value, null);
  assert.match(gateway.reason, /SCOPE_DENIED/);
});

test('the telemetry never fabricates a value for a subsystem with no facts', async t => {
  const p = paths(t);
  await seed(p, {call: false, dispatch: false});
  const report = measureSystem({env: env(p), scope, key});
  const availability = byId(report, 'inference.availability');
  assert.equal(availability.state, 'unmeasured');
  assert.match(availability.reason, /no model call/);
  const latency = byId(report, 'queue.dispatch-latency');
  assert.equal(latency.state, 'unmeasured');
  assert.match(latency.reason, /dispatched/);
  const success = byId(report, 'mission.success-rate');
  assert.equal(success.state, 'unmeasured');
  assert.match(success.reason, /terminal outcome/);
});

test('only measured objectives are recorded, and the silence stays silent', async t => {
  const p = paths(t);
  await seed(p);
  const observability = openObservability(p.observability, {mode: 'offline-rehearsal', scope});
  try {
    const report = measureSystem({env: env(p, ['queue', 'gateway']), scope, key});
    const result = await recordSystemMeasurements(observability, report.measurements);
    assert.deepEqual(result.recorded.map(r => r.sloId).sort(), ['budget.daily-ceiling', 'inference.availability', 'mission.success-rate', 'queue.dispatch-latency']);
    assert.deepEqual(result.unmeasured.map(u => u.sloId).sort(), ['audit.integrity', 'lease.exclusivity']);
    for (const sloId of ['audit.integrity', 'lease.exclusivity']) {
      assert.equal(observability.budget(sloId).state, 'unmeasured');
    }
    assert.deepEqual(observability.alerts(), []);
  } finally {
    observability.close();
  }
});

test('a failed objective breaches the mission objective and lands on the alert list', async t => {
  const p = paths(t);
  await seed(p, {fail: true});
  const report = measureSystem({env: env(p), scope, key});
  assert.equal(byId(report, 'mission.success-rate').value, 0);
  const observability = openObservability(p.observability, {mode: 'offline-rehearsal', scope});
  try {
    await recordSystemMeasurements(observability, report.measurements);
    const budget = observability.budget('mission.success-rate');
    assert.equal(budget.state, 'breached');
    const alerts = observability.alerts();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].sloId, 'mission.success-rate');
    assert.equal(alerts[0].reason, 'OBJECTIVE_BREACHED');
  } finally {
    observability.close();
  }
});

test('the operator surface measures, records and reports the alert list', async t => {
  const p = paths(t);
  await seed(p, {fail: true});
  const observability = openObservability(p.observability, {mode: 'offline-rehearsal', scope});
  observability.close();
  const telemetry = openSystemTelemetry({env: env(p), scope, key});
  const measured = telemetry.measure();
  assert.equal(measured.measurements.length, SLOS.length);
  const recorded = await telemetry.record();
  assert.equal(recorded.recorded.length, SLOS.length);
  assert.equal(recorded.unmeasured.length, 0);
  assert.equal(recorded.alerts.length, 1);
  assert.equal(recorded.alerts[0].sloId, 'mission.success-rate');
});

test('the telemetry refuses a scope and a key it cannot use', async t => {
  const p = paths(t);
  await seed(p);
  assert.throws(() => measureSystem({env: env(p), scope: {actor: 'owner'}, key}), /INVALID_TELEMETRY_SCOPE/);
  assert.throws(() => measureSystem({env: env(p), scope, key: 'not-a-buffer'}), /INVALID_TELEMETRY_KEY/);
  // Without the audit key the audit chain cannot be read, so the objective is
  // unmeasured rather than a fabricated integrity.
  const report = measureSystem({env: env(p), scope, key: null});
  assert.equal(byId(report, 'audit.integrity').state, 'unmeasured');
  assert.match(byId(report, 'audit.integrity').reason, /signing key/);
});
