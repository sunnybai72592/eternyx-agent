import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyObjectives, createFailureWatch } from '../src/failure-watch.mjs';
import { openObservability } from '../src/observability.mjs';
import { openFailureTrace } from '../src/failure-trace.mjs';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-failure-watch-'));
  const clock = (() => { let t = 1700000000000; return () => (t += 1000); })();
  const scope = { actor: 'local-operator', tenant: 'local' };
  const observability = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', scope, clock });
  const traces = openFailureTrace(join(dir, 'traces.sqlite'), { mode: 'offline-rehearsal', scope, clock });
  const pages = [];
  const watch = createFailureWatch({
    observability,
    traces,
    clock,
    page: async request => {
      pages.push(request);
      return { delivered: true, status: 200, reason: null };
    }
  });
  return { dir, clock, observability, traces, pages, watch };
}

test('a subsystem nobody configured and a subsystem with no data yet are not faults', () => {
  const classified = classifyObjectives([
    { sloId: 'mission.success-rate', subsystem: 'mission-runner', state: 'unmeasured', value: null, reason: 'the store is not configured' },
    { sloId: 'lease.exclusivity', subsystem: 'hosted-lease', state: 'unmeasured', value: null, reason: 'the lease has never been acquired' },
    { sloId: 'inference.availability', subsystem: 'inference-gateway', state: 'unmeasured', value: null, reason: 'the configured store is not present on disk' },
    { sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null }
  ]);

  assert.deepEqual(classified.breached.map(entry => entry.sloId), ['audit.integrity']);
  assert.deepEqual(classified.silent.map(entry => entry.sloId), ['inference.availability']);
  assert.deepEqual(classified.idle.map(entry => entry.sloId), ['lease.exclusivity']);
});

test('a breach is paged once and the repeat is suppressed', async () => {
  const { dir, observability, traces, pages, watch } = harness();
  try {
    const measurements = [{ sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null }];
    const first = await watch.sweep(measurements, { causes: { 'audit.integrity': { code: 'AUDIT_CHAIN_BROKEN', subsystem: 'audit-chain', detail: null } } });
    const second = await watch.sweep(measurements, { causes: { 'audit.integrity': { code: 'AUDIT_CHAIN_BROKEN', subsystem: 'audit-chain', detail: null } } });

    assert.equal(first.pages.length, 1);
    assert.equal(first.pages[0].delivered, true);
    assert.equal(first.pages[0].cause, 'AUDIT_CHAIN_BROKEN');
    assert.equal(second.pages.length, 0);
    assert.equal(second.suppressed.length, 1);
    assert.equal(pages.length, 1);

    const trace = traces.trace(first.pages[0].traceId);
    assert.equal(trace.rootCause.code, 'AUDIT_CHAIN_BROKEN');
    assert.equal(observability.incidents().length, 1);
    assert.equal(observability.verify().valid, true);
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a silent subsystem is paged with the reason it went quiet', async () => {
  const { dir, observability, traces, pages, watch } = harness();
  try {
    const measurements = [{ sloId: 'lease.exclusivity', subsystem: 'hosted-lease', state: 'unmeasured', value: null, reason: 'the configured store is not present on disk' }];
    const sweep = await watch.sweep(measurements);

    assert.equal(sweep.pages.length, 1);
    assert.equal(sweep.pages[0].kind, 'silent');
    assert.equal(sweep.pages[0].cause, 'SUBSYSTEM_SILENT');
    assert.equal(pages[0].cause.detail, 'the configured store is not present on disk');
    assert.equal(sweep.alerts.length, 0, 'a silent objective raises no service-level alert');
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page that cannot be delivered is reported as not delivered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-failure-watch-'));
  const clock = (() => { let t = 1700000000000; return () => (t += 1000); })();
  const scope = { actor: 'local-operator', tenant: 'local' };
  const observability = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', scope, clock });
  const traces = openFailureTrace(join(dir, 'traces.sqlite'), { mode: 'offline-rehearsal', scope, clock });
  try {
    const watch = createFailureWatch({
      observability,
      traces,
      clock,
      page: async () => ({ delivered: false, status: null, reason: 'CHANNEL_CONNECTION_ERROR' })
    });
    const sweep = await watch.sweep([{ sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null }]);
    assert.equal(sweep.pages[0].delivered, false);
    assert.equal(sweep.pages[0].reason, 'CHANNEL_CONNECTION_ERROR');
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
