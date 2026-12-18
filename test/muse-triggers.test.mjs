import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway, createModelGateway, functionGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';
import { defineConnector, createConnectorRegistry } from '../src/muse/connectors.mjs';
import { defineTrigger, openTriggerEngine, TRIGGER_MODES } from '../src/muse/triggers.mjs';
import { createMuse } from '../src/muse/orchestrator.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const tool = { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } };
const respond = { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Done.' };
const readPlan = { objective: 'measure red blue', steps: [tool, respond] };

function fixture(t, { triggers, plans = [readPlan], executor = createLocalToolExecutor(), clock } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-trig-'));
  let now = clock ?? 1000;
  const tick = () => now;
  const store = openThreadStore(join(dir, 'muse.sqlite'), { clock: tick });
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor, clock: tick });
  const engine = openTriggerEngine({ triggers, muse, store, scope, clock: tick });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse, engine, advance: ms => { now += ms; }, now: () => now };
}

function scheduleTrigger(overrides = {}) {
  return defineTrigger({ id: 'daily', kind: 'schedule', everyMs: 60000, title: 'Daily digest', objective: 'measure red blue', mode: 'read', ...overrides });
}
function eventTrigger(overrides = {}) {
  return defineTrigger({ id: 'on-alert', kind: 'event', event: 'alert', title: 'Alert', objective: 'measure red blue', mode: 'read', ...overrides });
}
function staleTrigger(overrides = {}) {
  return defineTrigger({ id: 'watch', kind: 'stale', ageMs: 60000, statuses: ['open', 'waiting'], title: 'Follow up', objective: 'follow up', mode: 'read', ...overrides });
}

test('a trigger definition is validated per kind', () => {
  const trigger = scheduleTrigger();
  assert.equal(trigger.id, 'daily');
  assert.equal(trigger.kind, 'schedule');
  assert.equal(trigger.mode, 'read');
  assert.equal(Object.isFrozen(trigger), true);
  assert.deepEqual(TRIGGER_MODES, ['read', 'write']);
  assert.throws(() => defineTrigger({}), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ ...trigger, kind: 'cron' }), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ ...trigger, mode: 'unattended' }), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ ...trigger, everyMs: 10 }), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ ...trigger, extra: true }), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ id: 'x', kind: 'stale', ageMs: 60000, statuses: ['done'], title: 't', objective: 'o', mode: 'read' }), /INVALID_TRIGGER/);
  assert.throws(() => defineTrigger({ id: 'x', kind: 'event', event: 'bad event', title: 't', objective: 'o', mode: 'read' }), /INVALID_TRIGGER/);
});

test('a schedule trigger opens a thread and runs it', async (t) => {
  const { store, engine } = fixture(t, { triggers: [scheduleTrigger()] });
  const engaged = await engine.fire(1000);
  assert.equal(engaged.length, 1);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(engaged[0].outcome, 'done');
  assert.equal(engaged[0].threadId, 'daily-0');
  const thread = store.thread(scope, 'daily-0');
  assert.equal(thread.status, 'done');
  assert.equal(thread.objective, 'measure red blue');
  assert.deepEqual(store.turns(scope, 'daily-0').map(x => x.kind), ['goal', 'notice', 'expectation', 'plan', 'tool', 'outcome']);
  assert.equal(store.verify(scope, 'daily-0').ok, true);
});

test('the engagement is recorded in the thread as a notice', async (t) => {
  const { store, engine } = fixture(t, { triggers: [scheduleTrigger()] });
  await engine.fire(1000);
  const notice = store.turns(scope, 'daily-0').find(x => x.kind === 'notice');
  assert.equal(notice.body.reason, 'TRIGGER_ENGAGED');
  assert.equal(notice.body.triggerId, 'daily');
  assert.equal(notice.body.mode, 'read');
});

test('a schedule trigger fires once per bucket', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger()] });
  assert.equal((await engine.fire(1000)).length, 1);
  assert.equal((await engine.fire(1000)).length, 0);
  assert.equal((await engine.fire(61000)).length, 1);
  assert.equal((await engine.fire(61000)).length, 0);
});

test('a read trigger needs no mandate', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'read' })] });
  const engaged = await engine.fire(1000);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(engaged[0].reason, undefined);
});

test('a write trigger without a mandate is skipped and opens no thread', async (t) => {
  const { store, engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })] });
  const engaged = await engine.fire(1000);
  assert.equal(engaged[0].status, 'skipped');
  assert.equal(engaged[0].reason, 'MANDATE_REQUIRED');
  assert.equal(store.thread(scope, 'daily-0'), null);
});

test('a write trigger fires once a mandate is registered', async (t) => {
  const { store, engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })] });
  const mandate = engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 600000 });
  assert.equal(mandate.triggerId, 'daily');
  assert.equal(mandate.grantedBy, 'operator');
  const engaged = await engine.fire(1000);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(store.thread(scope, 'daily-0').status, 'done');
  assert.equal(engine.mandates().length, 1);
  assert.equal(engine.revokeMandate('daily'), true);
  assert.equal(engine.mandates().length, 0);
});

test('a mandate is refused for a read trigger and outside its window', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'read' })] });
  assert.throws(() => engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 10 }), /MANDATE_NOT_APPLICABLE/);
  assert.throws(() => engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 10 }), /MANDATE_NOT_APPLICABLE/);
});

test('an expired or not-yet-valid mandate skips the write trigger', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })] });
  engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 5000, expiresAt: 6000 });
  const early = await engine.fire(1000);
  assert.equal(early[0].status, 'skipped');
  assert.equal(early[0].reason, 'MANDATE_NOT_YET_VALID');
  const late = await engine.fire(6000);
  assert.equal(late[0].status, 'skipped');
  assert.equal(late[0].reason, 'MANDATE_EXPIRED');
});

test('a mandate record is validated', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })] });
  assert.throws(() => engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0 }), /INVALID_MANDATE/);
  assert.throws(() => engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 10, expiresAt: 10 }), /INVALID_MANDATE/);
  assert.throws(() => engine.registerMandate({ triggerId: 'other', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 10 }), /INVALID_MANDATE/);
});

test('an unattended run never causes a side effect', async (t) => {
  let calls = 0;
  const connectors = createConnectorRegistry({
    connectors: [defineConnector({
      id: 'calendar',
      title: 'Calendar',
      capabilities: [{ name: 'calendar.create', sideEffect: 'write', description: 'Create.', scopes: [] }],
      handler: () => { calls += 1; return { created: true }; }
    })]
  });
  const executor = createLocalToolExecutor({ connectors });
  const writePlan = {
    objective: 'create an event',
    steps: [
      { id: 'step-1', kind: 'integration', title: 'Create', capability: 'calendar.create', input: { at: 'noon' } },
      { id: 'step-2', kind: 'respond', title: 'Report', text: 'Created.' }
    ]
  };
  const { store, engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })], plans: [writePlan], executor });
  engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 600000 });
  const engaged = await engine.fire(1000);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(engaged[0].outcome, 'failed');
  assert.equal(engaged[0].code, 'WRITE_REQUIRES_APPROVAL');
  assert.equal(calls, 0);
  assert.equal(store.thread(scope, 'daily-0').status, 'failed');
});

test('an unattended run that asks first waits for the operator', async (t) => {
  let calls = 0;
  const connectors = createConnectorRegistry({
    connectors: [defineConnector({
      id: 'calendar',
      title: 'Calendar',
      capabilities: [{ name: 'calendar.create', sideEffect: 'write', description: 'Create.', scopes: [] }],
      handler: () => { calls += 1; return { created: true }; }
    })]
  });
  const executor = createLocalToolExecutor({ connectors });
  const askFirstPlan = {
    objective: 'create an event',
    steps: [
      { id: 'step-1', kind: 'approval', title: 'Confirm', question: 'Create the event?', risk: 'high' },
      { id: 'step-2', kind: 'integration', title: 'Create', capability: 'calendar.create', input: { at: 'noon' } },
      { id: 'step-3', kind: 'respond', title: 'Report', text: 'Created.' }
    ]
  };
  // The trigger's own objective is the goal the plan is judged against, so it
  // asks for the event the plan creates.
  const { store, muse, engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write', objective: 'create an event' })], plans: [askFirstPlan], executor });
  engine.registerMandate({ triggerId: 'daily', id: 'm1', grantedBy: 'operator', grantedAt: 0, expiresAt: 600000 });
  const engaged = await engine.fire(1000);
  assert.equal(engaged[0].outcome, 'waiting');
  assert.equal(calls, 0);
  const status = await muse.status(scope, 'daily-0');
  const notice = status.turns.find(x => x.kind === 'notice' && x.body.reason === 'APPROVAL_REQUIRED');
  const done = await muse.resume(scope, 'daily-0', { approvalId: notice.body.approvalId, confirmation: 'APPROVE ' + notice.body.approvalId });
  assert.equal(done.status, 'done');
  assert.equal(calls, 1);
  assert.equal(store.verify(scope, 'daily-0').ok, true);
});

test('a stale trigger re-engages only old non-terminal threads', async (t) => {
  const { store, muse, engine, advance } = fixture(t, { triggers: [staleTrigger()] });
  await muse.start(scope, { threadId: 'old-1', title: 'Old', objective: 'measure red blue' });
  advance(120000);
  const engaged = await engine.fire(121000);
  assert.equal(engaged.length, 1);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(engaged[0].threadId, 'watch-old-1');
  assert.equal(store.thread(scope, 'old-1').status, 'open');
  assert.equal(store.thread(scope, 'watch-old-1').status, 'done');
  assert.equal(store.thread(scope, 'watch-old-1').objective, 'follow up (thread old-1)');
});

test('a stale trigger ignores recent and terminal threads', async (t) => {
  const { store, muse, engine, advance } = fixture(t, { triggers: [staleTrigger()] });
  advance(120000);
  await muse.start(scope, { threadId: 'fresh-1', title: 'Fresh', objective: 'measure red blue' });
  await muse.startAndRun(scope, { threadId: 'done-1', title: 'Done', objective: 'measure red blue' });
  const engaged = await engine.fire(121000);
  assert.equal(engaged.length, 0);
  assert.equal(store.thread(scope, 'fresh-1').status, 'open');
});

test('a stale trigger does not chase its own follow-up threads', async (t) => {
  const waitPlan = {
    objective: 'measure red blue',
    steps: [
      { id: 'step-1', kind: 'approval', title: 'Confirm', question: 'Proceed?', risk: 'low' },
      { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Done.' }
    ]
  };
  const { store, muse, engine, advance } = fixture(t, { triggers: [staleTrigger()], plans: [waitPlan] });
  await muse.start(scope, { threadId: 'old-1', title: 'Old', objective: 'measure red blue' });
  advance(120000);
  await engine.fire(121000);
  assert.equal(store.thread(scope, 'watch-old-1').status, 'waiting');
  advance(120000);
  const engaged = await engine.fire(242000);
  // The follow-up thread is stale-eligible by status but is excluded by the
  // engine, so only the original thread is considered and it is already
  // engaged.
  assert.equal(engaged.length, 1);
  assert.equal(engaged[0].reason, 'ALREADY_ENGAGED');
  assert.equal(store.thread(scope, 'watch-watch-old-1'), null);
});

test('an event trigger fires only for its own event', async (t) => {
  const { store, engine } = fixture(t, { triggers: [eventTrigger()], plans: [readPlan, readPlan] });
  assert.equal((await engine.emit('other')).length, 0);
  const engaged = await engine.emit('alert');
  assert.equal(engaged.length, 1);
  assert.equal(engaged[0].status, 'engaged');
  assert.equal(engaged[0].threadId, 'on-alert-alert-1');
  assert.equal(store.thread(scope, 'on-alert-alert-1').objective, 'measure red blue (event alert)');
  const second = await engine.emit('alert');
  assert.equal(second[0].threadId, 'on-alert-alert-2');
  assert.equal(store.thread(scope, 'on-alert-alert-2').status, 'done');
});

test('the ledger records engagements and skips', async (t) => {
  const { engine } = fixture(t, { triggers: [scheduleTrigger({ mode: 'write' })] });
  await engine.fire(1000);
  const ledger = engine.fired();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].reason, 'MANDATE_REQUIRED');
  assert.equal(ledger[0].status, 'skipped');
});

test('the engine refuses a malformed configuration', () => {
  assert.throws(() => openTriggerEngine({ triggers: [], muse: {}, store: {}, scope }), /INVALID_TRIGGER_CONFIG/);
  assert.throws(() => openTriggerEngine({ triggers: [scheduleTrigger()], muse: { start() {} }, store: { threads() {}, appendTurn() {} }, scope }), /INVALID_TRIGGER_CONFIG/);
  assert.throws(() => openTriggerEngine({ triggers: [scheduleTrigger()], muse: { start() {}, run() {}, status() {} }, store: { threads() {}, appendTurn() {} }, scope: { actor: 'a' } }), /INVALID_TRIGGER_CONFIG/);
  assert.throws(() => openTriggerEngine({ triggers: [scheduleTrigger(), scheduleTrigger()], muse: { start() {}, run() {}, status() {} }, store: { threads() {}, appendTurn() {} }, scope }), /DUPLICATE_TRIGGER/);
});

test('a trigger cannot be created by a plan', async (t) => {
  let seen = null;
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-trig-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const muse = createMuse({ store, gateway: createModelGateway({ adapter: functionGateway((request) => { seen = request; return readPlan; }, { name: 'capture' }) }), executor: createLocalToolExecutor() });
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal('triggers' in seen, false);
  assert.equal('mandate' in seen, false);
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'notice' && x.body.reason === 'TRIGGER_ENGAGED'), false);
});
