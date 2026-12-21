import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFailureWatch} from '../src/failure-watch.mjs';
import {createInMemoryWatchState} from '../src/failure-watch-state.mjs';
import {openObservability} from '../src/observability.mjs';
import {openFailureTrace} from '../src/failure-trace.mjs';

function harness({state = createInMemoryWatchState(), page = async () => ({delivered: true, status: 200, reason: null}), clock = (() => { let t = 1700000000000; return () => (t += 1000); })()} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-watch-durability-'));
  const scope = {actor: 'local-operator', tenant: 'local'};
  const observability = openObservability(join(dir, 'observability.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  const traces = openFailureTrace(join(dir, 'traces.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  const watch = createFailureWatch({observability, traces, page, clock, state});
  return {dir, clock, observability, traces, watch, state};
}

const breached = [{sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 0, reason: null}];
const healthy = [{sloId: 'audit.integrity', subsystem: 'audit-chain', state: 'measured', value: 1, reason: null}];

test('a fault paged by one watch is not paged again by the watch that replaces it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-watch-durability-'));
  const state = createInMemoryWatchState();
  const clock = (() => { let t = 1700000000000; return () => (t += 1000); })();
  const scope = {actor: 'local-operator', tenant: 'local'};
  const observability = openObservability(join(dir, 'observability.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  const traces = openFailureTrace(join(dir, 'traces.sqlite'), {mode: 'offline-rehearsal', scope, clock});
  try {
    const pages = [];
    const page = async request => {
      pages.push(request);
      return {delivered: true, status: 200, reason: null};
    };
    const first = createFailureWatch({observability, traces, page, clock, state});
    await first.sweep(breached);
    const second = createFailureWatch({observability, traces, page, clock, state});
    const sweep = await second.sweep(breached);
    assert.equal(pages.length, 1);
    assert.equal(sweep.pages.length, 0);
    assert.equal(sweep.suppressed[0].reason, 'already-paged');
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a page that cannot be delivered is retried after the backoff and not before', async () => {
  let now = 1700000000000;
  const clock = () => now;
  const state = createInMemoryWatchState();
  const attempts = [];
  const page = async request => {
    attempts.push(request.attempt);
    return {delivered: false, status: null, reason: 'CHANNEL_CONNECTION_ERROR'};
  };
  const {dir, observability, traces, watch} = harness({state, page, clock});
  try {
    const first = await watch.sweep(breached);
    assert.equal(first.pages.length, 1);
    assert.equal(first.pages[0].delivered, false);
    assert.equal(first.pages[0].attempt, 1);

    const tooSoon = await watch.sweep(breached);
    assert.equal(tooSoon.pages.length, 0);
    assert.equal(tooSoon.suppressed[0].reason, 'backoff');

    now += 60000;
    const retry = await watch.sweep(breached);
    assert.equal(retry.pages.length, 1);
    assert.equal(retry.pages[0].attempt, 2);

    const record = await state.get({sloId: 'audit.integrity', cause: 'OBJECTIVE_BREACHED'});
    assert.equal(record.state, 'firing');
    assert.equal(record.attempts, 2);
    assert.equal(record.occurrences, 3);
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a fault that never delivers stops being attempted after the attempt budget', async () => {
  let now = 1700000000000;
  const clock = () => now;
  const state = createInMemoryWatchState();
  const page = async () => ({delivered: false, status: null, reason: 'CHANNEL_CONNECTION_ERROR'});
  const {dir, observability, traces, watch} = harness({state, page, clock});
  try {
    for (let index = 0; index < 5; index += 1) {
      now += 86400000;
      await watch.sweep(breached);
    }
    now += 86400000;
    const exhausted = await watch.sweep(breached);
    assert.equal(exhausted.pages.length, 0);
    assert.equal(exhausted.suppressed[0].reason, 'attempts-exhausted');
    const record = await state.get({sloId: 'audit.integrity', cause: 'OBJECTIVE_BREACHED'});
    assert.equal(record.attempts, 5);
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a fault that clears closes its incident and is armed again', async () => {
  const state = createInMemoryWatchState();
  const {dir, observability, traces, watch} = harness({state});
  try {
    const failed = await watch.sweep(breached);
    assert.equal(failed.pages.length, 1);
    const incidentId = failed.pages[0].incidentId;

    const recovered = await watch.sweep(healthy);
    assert.equal(recovered.closed.length, 1);
    assert.equal(recovered.closed[0].state, 'resolved');
    assert.equal(observability.incident(incidentId).state, 'resolved');
    assert.equal((await state.list()).length, 0);

    const brokenAgain = await watch.sweep(breached);
    assert.equal(brokenAgain.pages.length, 1);
    assert.notEqual(brokenAgain.pages[0].incidentId, incidentId);
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a silent objective that comes back cannot be closed on an unmeasured signal', async () => {
  const state = createInMemoryWatchState();
  const {dir, observability, traces, watch} = harness({state});
  try {
    const silent = await watch.sweep([{sloId: 'lease.exclusivity', subsystem: 'hosted-lease', state: 'unmeasured', value: null, reason: 'the configured store is not present on disk'}]);
    assert.equal(silent.pages.length, 1);
    const recovered = await watch.sweep([{sloId: 'lease.exclusivity', subsystem: 'hosted-lease', state: 'unmeasured', value: null, reason: 'the lease has never been acquired'}]);
    assert.equal(recovered.closed.length, 1);
    assert.equal(recovered.closed[0].state, 'not-closed');
    assert.match(recovered.closed[0].reason, /INCIDENT_RESOLUTION/);
  } finally {
    observability.close();
    traces.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
