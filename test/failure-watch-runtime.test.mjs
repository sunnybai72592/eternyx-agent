import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runHostedFailureWatch} from '../src/failure-watch-runtime.mjs';
import {openObservability} from '../src/observability.mjs';
import {openFailureTrace} from '../src/failure-trace.mjs';
import {createInMemoryWatchState} from '../src/failure-watch-state.mjs';

const scope = {actor: 'local-operator', tenant: 'local'};

function harness({clock = (() => { let t = 1700000000000; return () => (t += 1000); })()} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-watch-runtime-'));
  const openers = {
    openObservability: async () => openObservability(join(dir, 'observability.sqlite'), {mode: 'offline-rehearsal', scope, clock}),
    openTraces: async () => openFailureTrace(join(dir, 'traces.sqlite'), {mode: 'offline-rehearsal', scope, clock}),
    openState: async () => createInMemoryWatchState()
  };
  return {dir, clock, openers};
}

const breached = [{sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null}];

test('the runtime sweeps the injected telemetry source and pages a fault', async () => {
  const {dir, clock, openers} = harness();
  const pages = [];
  try {
    const result = await runHostedFailureWatch({
      scope,
      clock,
      page: async request => {
        pages.push(request);
        return {delivered: true, status: 200, reason: null};
      },
      measure: async () => breached,
      maxSweeps: 1,
      ...openers
    });
    assert.equal(result.sweeps, 1);
    assert.equal(result.results[0].pages.length, 1);
    assert.equal(result.results[0].pages[0].delivered, true);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].sloId, 'audit.integrity');
    assert.equal(result.chain.valid, true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('the runtime waits out its interval between sweeps and does not page a fault twice', async () => {
  const {dir, clock, openers} = harness();
  const pages = [];
  const sleeps = [];
  try {
    const result = await runHostedFailureWatch({
      scope,
      clock,
      page: async request => {
        pages.push(request);
        return {delivered: true, status: 200, reason: null};
      },
      measure: async () => breached,
      maxSweeps: 2,
      intervalMs: 1000,
      sleep: async ms => sleeps.push(ms),
      ...openers
    });
    assert.equal(result.sweeps, 2);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(pages.length, 1);
    assert.equal(result.results[1].pages.length, 0);
    assert.equal(result.results[1].suppressed[0].reason, 'already-paged');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('the runtime pages through the escalation surface when it is given one', async () => {
  const {dir, clock, openers} = harness();
  try {
    const result = await runHostedFailureWatch({
      scope,
      clock,
      escalation: {path: join(dir, 'escalation.sqlite'), mode: 'local-rehearsal', scope},
      measure: async () => breached,
      maxSweeps: 1,
      ...openers
    });
    assert.equal(result.results[0].pages.length, 1);
    assert.equal(result.results[0].pages[0].delivered, true);
    assert.equal(result.escalation.valid, true);
    assert.equal(result.escalation.entries > 0, true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('the runtime refuses a missing page route and an invalid interval', async () => {
  const {dir, openers} = harness();
  try {
    await assert.rejects(() => runHostedFailureWatch({scope, measure: async () => breached, ...openers}), /INVALID_PAGE_FUNCTION/);
    await assert.rejects(() => runHostedFailureWatch({scope, page: async () => ({delivered: true}), intervalMs: 0, measure: async () => breached, ...openers}), /INVALID_RUNTIME_INTERVAL/);
    await assert.rejects(() => runHostedFailureWatch({scope, page: async () => ({delivered: true}), maxSweeps: 0, measure: async () => breached, ...openers}), /INVALID_RUNTIME_SWEEPS/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('the runtime refuses a telemetry source that returns no measurement set', async () => {
  const {dir, openers} = harness();
  try {
    await assert.rejects(() => runHostedFailureWatch({
      scope,
      page: async () => ({delivered: true, status: 200, reason: null}),
      measure: async () => ({nothing: true}),
      ...openers
    }), /INVALID_RUNTIME_MEASUREMENTS/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
