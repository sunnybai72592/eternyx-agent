import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openObservability, SLOS } from '../src/observability.mjs';
import { openObjectiveQueue } from '../src/objective-queue.mjs';
import { openHostedExecution, issueHostedPrincipal } from '../src/hosted-execution.mjs';
import { createPrincipalAuthority } from '../src/principal.mjs';
import { createObservabilityCollector, openObservabilityCollector, auditCollectorContinuity, COLLECTOR_WORK_ID } from '../src/observability-collector.mjs';

function scope() { return { actor: 'release-operator', tenant: 'local' }; }

function harness({ leaseMs = 30000, clock = Date.now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-collector-'));
  const key = randomBytes(48);
  const authority = createPrincipalAuthority({ key, clock });
  const token = issueHostedPrincipal(authority, { subject: 'release-operator', tenant: 'local' });
  const hosted = openHostedExecution(join(dir, 'hosted.sqlite'), { clock, leaseMs });
  const observability = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', scope: scope(), clock });
  const measurements = SLOS.map(slo => ({ sloId: slo.id, subsystem: slo.subsystem, state: 'measured', value: slo.metric === 'success_rate' ? 1 : 10, reason: null, detail: { sample: true } }));
  const measure = () => ({ measurements });
  const cleanup = () => {
    try { hosted.close(); } catch { /* already closed */ }
    try { observability.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, key, authority, token, hosted, observability, measurements, measure, cleanup, scope: scope() };
}

test('the collector claims the work item and writes the objectives it measured', async () => {
  const h = harness();
  try {
    const collector = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    const claim = collector.acquire();
    assert.equal(claim.fence >= 1, true);
    assert.equal(claim.hostId, 'host-a');
    const sweep = await collector.sweep();
    assert.equal(sweep.state, 'swept');
    assert.equal(sweep.recorded, SLOS.length);
    assert.equal(sweep.unmeasured, 0);
    for (const slo of SLOS) {
      const rows = h.observability.measurements(slo.id, { windowMs: 86400000, limit: 10 });
      assert.equal(rows.length, 1);
    }
    assert.equal(collector.status().state, 'running');
  } finally { h.cleanup(); }
});

test('every measurement the collector writes names the host and the fence that wrote it', async () => {
  const h = harness();
  try {
    const collector = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    collector.acquire();
    await collector.sweep();
    const rows = h.observability.measurements('mission.success-rate', { windowMs: 86400000, limit: 10, includeDetail: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].detail.collector.hostId, 'host-a');
    assert.equal(rows[0].detail.collector.workId, COLLECTOR_WORK_ID);
    assert.equal(rows[0].detail.collector.fence, collector.status().fence);
    assert.equal(rows[0].detail.source, 'system-telemetry');
  } finally { h.cleanup(); }
});

test('only one collector may hold the work item at a time', async () => {
  const h = harness();
  try {
    const first = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    first.acquire();
    const second = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-b', clock: Date.now
    });
    assert.throws(() => second.acquire(), /HOSTED_WORK_ALREADY_LEASED/);
    assert.equal(second.status().state, 'idle');
  } finally { h.cleanup(); }
});

test('a collector whose lease was taken over is fenced out and stops writing', async () => {
  let now = Date.now();
  const clock = () => now;
  const h = harness({ leaseMs: 200, clock });
  try {
    const a = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock
    });
    a.acquire();
    await a.sweep();
    const before = h.observability.measurements('mission.success-rate', { windowMs: 86400000, limit: 50 }).length;

    // The lease expires and another host takes the work over.
    now += 1000;
    const b = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-b', clock
    });
    const takeover = b.acquire();
    assert.equal(takeover.takeover, true);
    assert.equal(takeover.fence > a.status().fence, true);

    // The fenced-out collector refuses to write.
    const sweep = await a.sweep();
    assert.equal(sweep.state, 'fenced-out');
    assert.equal(a.status().state, 'fenced-out');
    assert.equal(a.status().fencedOutReason, 'HOSTED_FENCE_LOST');
    const after = h.observability.measurements('mission.success-rate', { windowMs: 86400000, limit: 50 }).length;
    assert.equal(after, before);

    // The new holder keeps writing.
    const good = await b.sweep();
    assert.equal(good.state, 'swept');
  } finally { h.cleanup(); }
});

test('the continuity audit reports a write from a stale writer', async () => {
  const h = harness();
  try {
    const collector = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    collector.acquire();
    await collector.sweep();
    const clean = auditCollectorContinuity(h.observability);
    assert.equal(clean.continuous, true);
    assert.equal(clean.violations.length, 0);
    assert.equal(clean.measurements, SLOS.length);

    // A stale writer: a measurement stamped with a fence lower than the one
    // already recorded. It is written directly into the store, because the
    // point of the audit is to catch exactly what the fenced protocol is
    // supposed to prevent.
    h.observability.record('mission.success-rate', 1, { detail: { collector: { hostId: 'host-old', workId: COLLECTOR_WORK_ID, fence: 0 } } });
    const dirty = auditCollectorContinuity(h.observability);
    assert.equal(dirty.continuous, false);
    assert.equal(dirty.violations.length >= 1, true);
    assert.equal(dirty.violations[0].reason, 'STALE_FENCE_WRITE');
    assert.equal(dirty.violations[0].fence, 0);
    assert.equal(dirty.violations[0].highestFence >= 1, true);
  } finally { h.cleanup(); }
});

test('a collector for another tenant cannot write into this tenant objectives', async () => {
  const h = harness();
  try {
    const other = issueHostedPrincipal(h.authority, { subject: 'other-operator', tenant: 'other' });
    assert.throws(() => createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: other, observability: h.observability,
      measure: h.measure, scope: h.scope, hostId: 'host-a', clock: Date.now
    }), /COLLECTOR_TENANT_MISMATCH/);
  } finally { h.cleanup(); }
});

test('an objective that could not be measured stays unmeasured', async () => {
  const h = harness();
  try {
    const collector = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: () => ({ measurements: [{ sloId: 'mission.success-rate', subsystem: 'mission-runner', state: 'measured', value: 1, reason: null, detail: null }, { sloId: 'queue.dispatch-latency', subsystem: 'objective-queue', state: 'unmeasured', value: null, reason: 'the queue is not configured', detail: null }] }),
      scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    collector.acquire();
    const sweep = await collector.sweep();
    assert.equal(sweep.recorded, 1);
    assert.equal(sweep.unmeasured, 1);
    assert.equal(h.observability.measurements('queue.dispatch-latency', { windowMs: 86400000, limit: 10 }).length, 0);
  } finally { h.cleanup(); }
});

test('a failed sweep is counted and the collector keeps going', async () => {
  const h = harness();
  try {
    let calls = 0;
    const collector = createObservabilityCollector({
      hosted: h.hosted, authority: h.authority, token: h.token, observability: h.observability,
      measure: () => { calls += 1; if (calls === 1) throw Error('the store could not be read'); return { measurements: h.measurements }; },
      scope: h.scope, hostId: 'host-a', clock: Date.now
    });
    collector.acquire();
    assert.equal((await collector.sweep()).state, 'failed');
    assert.equal((await collector.sweep()).state, 'swept');
    assert.equal(collector.status().failures, 1);
    assert.equal(collector.status().state, 'running');
  } finally { h.cleanup(); }
});

test('the collector opened from the environment records into the configured store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-collector-env-'));
  try {
    const key = randomBytes(48);
    const authority = createPrincipalAuthority({ key });
    const token = issueHostedPrincipal(authority, { subject: 'local-operator', tenant: 'local' });
    const hostedPath = join(dir, 'hosted.sqlite');
    const observabilityPath = join(dir, 'observability.sqlite');
    const queuePath = join(dir, 'queue.sqlite');
    const queue = openObjectiveQueue(queuePath, { mode: 'local-rehearsal' });
    const scoped = queue.scope(scope());
    const submitted = scoped.submit({ eventId: 'collector-objective', priority: 1, graph: { objective: 'Collector total', tasks: [{ id: 'a', tool: 'math.sum', input: { values: [2, 3] }, dependsOn: [] }] } });
    scoped.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
    await scoped.dispatchNext();
    queue.close();
    const hosted = openHostedExecution(hostedPath);
    hosted.submit({ authority, token, workId: COLLECTOR_WORK_ID, objective: 'Refresh the service objectives from the subsystems that own their facts' });
    hosted.close();
    const env = {
      ETERNYX_OBSERVABILITY_PATH: observabilityPath,
      ETERNYX_HOSTED_STORE: hostedPath,
      ETERNYX_HOSTED_KEY: key.toString('hex'),
      ETERNYX_HOSTED_TOKEN: token,
      ETERNYX_QUEUE_PATH: queuePath
    };
    const collector = openObservabilityCollector({ env, scope: scope(), hostId: 'host-env' });
    try {
      collector.acquire();
      const sweep = await collector.sweep();
      assert.equal(sweep.state, 'swept');
      const store = openObservability(observabilityPath, { mode: 'offline-rehearsal', scope: scope() });
      try {
        const rows = store.measurements('mission.success-rate', { windowMs: 86400000, limit: 10, includeDetail: true });
        assert.equal(rows.length >= 1, true);
        assert.equal(rows[0].detail.collector.hostId, 'host-env');
        const audit = collector.audit();
        assert.equal(audit.continuous, true);
      } finally { store.close(); }
    } finally { collector.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
