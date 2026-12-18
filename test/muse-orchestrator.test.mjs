import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway, createModelGateway, functionGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor, createNullExecutor } from '../src/muse/executor.mjs';
import { defineConnector, createConnectorRegistry, verifyConnectorReceipt } from '../src/muse/connectors.mjs';
import { openMuseMemory } from '../src/muse/memory.mjs';
import { createMuse, expectationFor } from '../src/muse/orchestrator.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const other = { actor: 'alice', tenant: 'other' };
const tool = { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } };
const respond = { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Measured.' };
const plan = { objective: 'measure red blue', steps: [tool, respond] };
const approvalStep = { id: 'step-2', kind: 'approval', title: 'Confirm the measure', question: 'Run the measure?', risk: 'low' };
const approvalPlan = { objective: 'measure red blue', steps: [tool, approvalStep, { ...respond, id: 'step-3' }] };
const twoApprovalPlan = {
  objective: 'measure red blue',
  steps: [
    { id: 'step-1', kind: 'approval', title: 'First', question: 'First?', risk: 'low' },
    { ...tool, id: 'step-2' },
    { id: 'step-3', kind: 'approval', title: 'Second', question: 'Second?', risk: 'high' },
    { ...respond, id: 'step-4' }
  ]
};

function fixture(t, plans = [plan]) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor: createLocalToolExecutor() });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse };
}

function directStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function memoryStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-mem-'));
  const memory = openMuseMemory(join(dir, 'memory.sqlite'));
  t.after(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  return memory;
}

test('a goal runs to a verified outcome and the thread verifies', async (t) => {
  const { store, muse } = fixture(t);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'done');
  assert.equal(result.text, 'Measured.');
  assert.equal(result.evidence.length, 1);
  assert.match(result.evidence[0].outputHash, /^[0-9a-f]{64}$/);
  const turns = store.turns(scope, 't1');
  assert.deepEqual(turns.map(x => x.kind), ['goal', 'expectation', 'plan', 'tool', 'outcome']);
  assert.deepEqual(turns.map(x => x.role), ['user', 'system', 'agent', 'tool', 'agent']);
  assert.equal(store.verify(scope, 't1').ok, true);
  assert.equal(store.thread(scope, 't1').status, 'done');
});

test('the expectation contract is recorded before the plan', async (t) => {
  const { store, muse } = fixture(t);
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const turns = store.turns(scope, 't1');
  const expectation = turns.find(x => x.kind === 'expectation');
  const planTurn = turns.find(x => x.kind === 'plan');
  assert.ok(expectation.seq < planTurn.seq);
  assert.equal(expectation.body.done, expectationFor('measure red blue').done);
  assert.match(planTurn.body.digest, /^[0-9a-f]{64}$/);
});

test('an unregistered integration ends in waiting, never done', async (t) => {
  const { store, muse } = fixture(t, [{
    objective: 'book a slot',
    steps: [{ id: 'step-1', kind: 'integration', title: 'Book', capability: 'calendar.create', input: { at: 'noon' } }]
  }]);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Book', objective: 'book a slot' });
  assert.equal(result.status, 'waiting');
  assert.equal(result.capability, 'calendar.create');
  assert.equal(store.thread(scope, 't1').status, 'waiting');
  const notice = store.turns(scope, 't1').find(x => x.kind === 'notice');
  assert.equal(notice.body.reason, 'INTEGRATION_REQUIRED');
  await assert.rejects(() => muse.run(scope, 't1'), /THREAD_NOT_OPEN/);
});

test('an approval step pauses the thread and a typed confirmation resumes it', async (t) => {
  const { store, muse } = fixture(t, [approvalPlan]);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.reason, 'APPROVAL_REQUIRED');
  assert.match(waiting.approvalId, /^[0-9a-f]{64}$/);
  assert.equal(waiting.question, 'Run the measure?');
  assert.equal(store.thread(scope, 't1').status, 'waiting');
  assert.deepEqual(store.turns(scope, 't1').map(x => x.kind), ['goal', 'expectation', 'plan', 'tool', 'notice']);
  await assert.rejects(() => muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE nope' }), /INVALID_CONFIRMATION/);
  await assert.rejects(() => muse.resume(scope, 't1', { approvalId: '0'.repeat(64), confirmation: 'APPROVE ' + waiting.approvalId }), /APPROVAL_MISMATCH/);
  assert.equal(store.thread(scope, 't1').status, 'waiting');
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(done.status, 'done');
  assert.equal(done.evidence.length, 1);
  assert.equal(store.thread(scope, 't1').status, 'done');
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('an approval cannot be replayed after the thread closed', async (t) => {
  const { muse } = fixture(t, [approvalPlan]);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  await assert.rejects(() => muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId }), /THREAD_NOT_WAITING/);
});

test('a denied approval fails the thread', async (t) => {
  const { store, muse } = fixture(t, [approvalPlan]);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  await assert.rejects(() => muse.reject(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'DENY nope' }), /INVALID_CONFIRMATION/);
  const denied = await muse.reject(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'DENY ' + waiting.approvalId });
  assert.equal(denied.status, 'failed');
  assert.equal(denied.code, 'APPROVAL_DENIED');
  assert.equal(store.thread(scope, 't1').status, 'failed');
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('each approval in a plan needs its own decision', async (t) => {
  const { muse } = fixture(t, [twoApprovalPlan]);
  const first = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(first.status, 'waiting');
  const second = await muse.resume(scope, 't1', { approvalId: first.approvalId, confirmation: 'APPROVE ' + first.approvalId });
  assert.equal(second.status, 'waiting');
  assert.notEqual(second.approvalId, first.approvalId);
  await assert.rejects(() => muse.resume(scope, 't1', { approvalId: first.approvalId, confirmation: 'APPROVE ' + first.approvalId }), /APPROVAL_MISMATCH/);
  const done = await muse.resume(scope, 't1', { approvalId: second.approvalId, confirmation: 'APPROVE ' + second.approvalId });
  assert.equal(done.status, 'done');
  assert.equal(done.evidence.length, 1);
});

test('a tool the executor does not register fails the run', async (t) => {
  const { store, muse } = fixture(t, [{
    objective: 'read a file',
    steps: [{ id: 'step-1', kind: 'tool', title: 'Read', tool: 'fs.read', input: { path: '/etc/passwd' } }, respond]
  }]);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Read', objective: 'read a file' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'TOOL_DENIED');
  const failure = store.turns(scope, 't1').find(x => x.kind === 'failure');
  // The failure carries its own outcome, so a thread that is reopened, listed
  // or exported still says what happened.
  assert.equal(failure.body.stepId, 'step-1');
  assert.equal(failure.body.code, 'TOOL_DENIED');
  assert.equal(failure.body.outcome.verdict, 'failed');
  assert.equal(failure.body.outcome.reason, 'TOOL_DENIED');
  assert.equal(failure.body.outcome.claim, null);
  assert.equal(store.thread(scope, 't1').status, 'failed');
});

test('an invalid plan is recorded as a failure, not executed', async (t) => {
  const { store, muse } = fixture(t, [{ objective: 'x', steps: [tool] }]);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'X', objective: 'x' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'INVALID_PLAN_TERMINAL');
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'tool'), false);
});

test('a receipt that names the wrong step is refused', async (t) => {
  const store = directStore(t);
  const liar = {
    name: 'liar',
    catalog: () => [],
    async execute() { return { status: 'verified', receipt: { taskId: 'other', tool: 'text.stats', outputHash: 'x' } }; }
  };
  const muse = createMuse({ store, gateway: scriptedGateway([plan]), executor: liar });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'RECEIPT_MISMATCH');
});

test('a gateway failure fails the thread with its code', async (t) => {
  const store = directStore(t);
  const muse = createMuse({ store, gateway: { propose() { throw Error('MODEL_GATEWAY_BUDGET_EXHAUSTED'); } }, executor: createLocalToolExecutor() });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'X', objective: 'x' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'MODEL_GATEWAY_BUDGET_EXHAUSTED');
});

test('intake is idempotent for the same thread', async (t) => {
  const { store, muse } = fixture(t);
  const a = await muse.start(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const b = await muse.start(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.deepEqual(a.thread, b.thread);
  assert.equal(store.turns(scope, 't1').length, 1);
});

test('a thread cannot be run twice', async (t) => {
  const { muse } = fixture(t);
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  await assert.rejects(() => muse.run(scope, 't1'), /THREAD_NOT_OPEN/);
});

test('the orchestrator refuses missing dependencies', () => {
  assert.throws(() => createMuse({}), /INVALID_MUSE_STORE/);
  assert.throws(() => createMuse({ store: { openThread() {}, thread() {}, turns() {}, appendTurn() {}, transition() {}, setStatus() {} } }), /INVALID_MUSE_GATEWAY/);
});

test('a model gateway that validates still drives the loop', async (t) => {
  const store = directStore(t);
  const gateway = createModelGateway({ adapter: scriptedGateway([plan]) });
  const muse = createMuse({ store, gateway, executor: createLocalToolExecutor() });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'done');
  assert.equal(gateway.calls(), 1);
});

test('a scoped profile is offered to the planner and the run is remembered', async (t) => {
  const store = directStore(t);
  const memory = memoryStore(t);
  memory.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  let seen = null;
  const gateway = createModelGateway({ adapter: functionGateway((request) => { seen = request; return plan; }, { name: 'capture' }) });
  const muse = createMuse({ store, gateway, executor: createLocalToolExecutor(), memory });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'done');
  assert.equal(result.memoryRecorded, true);
  assert.equal(seen.memory.profile[0].key, 'timezone');
  assert.equal(memory.episodes(scope).length, 1);
  assert.equal(memory.episodes(scope)[0].objective, 'measure red blue');
  assert.equal(memory.verify(scope).ok, true);
});

test('a completed run is recalled on the next plan', async (t) => {
  const store = directStore(t);
  const memory = memoryStore(t);
  let seen = null;
  const gateway = createModelGateway({ adapter: functionGateway((request) => { seen = request; return plan; }, { name: 'capture' }) });
  const muse = createMuse({ store, gateway, executor: createLocalToolExecutor(), memory });
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(seen.memory.episodes.length, 0);
  await muse.startAndRun(scope, { threadId: 't2', title: 'Measure', objective: 'measure red blue' });
  assert.ok(seen.memory.episodes.length >= 1);
  assert.equal(seen.memory.episodes[0].objective, 'measure red blue');
});

test('a memory recall failure fails the thread', async (t) => {
  const store = directStore(t);
  const broken = { recall() { throw Error('MEMORY_DOWN'); }, recordEpisode() {} };
  const muse = createMuse({ store, gateway: scriptedGateway([plan]), executor: createLocalToolExecutor(), memory: broken });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'MEMORY_RECALL_FAILED');
});

test('a memory write failure is a notice and not a changed outcome', async (t) => {
  const store = directStore(t);
  const flaky = { recall() { return { profile: [], episodes: [] }; }, recordEpisode() { throw Error('MEMORY_WRITE_DOWN'); } };
  const muse = createMuse({ store, gateway: scriptedGateway([plan]), executor: createLocalToolExecutor(), memory: flaky });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'done');
  assert.equal(result.memoryRecorded, false);
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'notice' && x.body.reason === 'MEMORY_WRITE_FAILED'), true);
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('memory is scoped to the actor and tenant of the thread', async (t) => {
  const store = directStore(t);
  const memory = memoryStore(t);
  memory.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  let seen = null;
  const gateway = createModelGateway({ adapter: functionGateway((request) => { seen = request; return plan; }, { name: 'capture' }) });
  const muse = createMuse({ store, gateway, executor: createLocalToolExecutor(), memory });
  await muse.startAndRun(other, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.deepEqual(seen.memory.profile, []);
  assert.deepEqual(seen.memory.episodes, []);
});

test('the orchestrator refuses a malformed memory dependency', () => {
  const store = { openThread() {}, thread() {}, turns() {}, appendTurn() {}, transition() {}, setStatus() {} };
  assert.throws(() => createMuse({ store, gateway: { propose() {} }, executor: { execute() {}, catalog() {} }, memory: {} }), /INVALID_MUSE_MEMORY/);
});

// --- connectors -----------------------------------------------------------

const listStep = { id: 'step-1', kind: 'integration', title: 'List events', capability: 'calendar.list', input: { from: 'today' } };
const listPlan = { objective: 'list events', steps: [listStep, respond] };
const createStep = { id: 'step-2', kind: 'integration', title: 'Create event', capability: 'calendar.create', input: { at: 'noon' } };
const writePlan = { objective: 'create event', steps: [createStep, { ...respond, id: 'step-3' }] };
const approvedWritePlan = {
  objective: 'create event',
  steps: [
    { id: 'step-1', kind: 'approval', title: 'Confirm create', question: 'Create the event?', risk: 'high' },
    createStep,
    { ...respond, id: 'step-3' }
  ]
};
const separatedWritePlan = {
  objective: 'create event',
  steps: [
    { id: 'step-1', kind: 'approval', title: 'Confirm create', question: 'Create the event?', risk: 'high' },
    { ...tool, id: 'step-2' },
    { ...createStep, id: 'step-3' },
    { ...respond, id: 'step-4' }
  ]
};

function connectorExecutor({ handler = () => ({ ok: true }), sideEffect = 'read', capability = 'calendar.list' } = {}) {
  const connectors = createConnectorRegistry({
    connectors: [defineConnector({
      id: 'calendar',
      title: 'Calendar',
      capabilities: [{ name: capability, sideEffect, description: 'Do the thing.', scopes: [] }],
      handler
    })]
  });
  return createLocalToolExecutor({ connectors });
}
function connectorFixture(t, plans, executor) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-con-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse };
}

test('a registered read integration runs and its receipt is recorded', async (t) => {
  const executor = connectorExecutor({ handler: () => ({ events: 2 }) });
  const { store, muse } = connectorFixture(t, [listPlan], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'List', objective: 'list events' });
  assert.equal(result.status, 'done');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].tool, 'calendar.list');
  assert.equal(result.evidence[0].connector, 'calendar');
  assert.equal(result.evidence[0].sideEffect, 'read');
  assert.match(result.evidence[0].outputHash, /^[0-9a-f]{64}$/);
  const turns = store.turns(scope, 't1');
  assert.deepEqual(turns.map(x => x.kind), ['goal', 'expectation', 'plan', 'tool', 'outcome']);
  const toolTurn = turns.find(x => x.kind === 'tool');
  assert.equal(toolTurn.body.tool, 'calendar.list');
  assert.equal(toolTurn.body.connector, 'calendar');
  assert.equal(verifyConnectorReceipt(toolTurn.body.receipt), true);
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('a capability the registry did not register still ends in waiting', async (t) => {
  const executor = connectorExecutor();
  const { store, muse } = connectorFixture(t, [{
    objective: 'send mail',
    steps: [{ id: 'step-1', kind: 'integration', title: 'Send', capability: 'mail.send', input: {} }, respond]
  }], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Send', objective: 'send mail' });
  assert.equal(result.status, 'waiting');
  assert.equal(result.capability, 'mail.send');
  assert.equal(store.thread(scope, 't1').status, 'waiting');
});

test('a write integration without an adjacent approval is refused before the handler runs', async (t) => {
  let calls = 0;
  const executor = connectorExecutor({ sideEffect: 'write', capability: 'calendar.create', handler: () => { calls += 1; return { ok: true }; } });
  const { store, muse } = connectorFixture(t, [writePlan], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Create', objective: 'create event' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'WRITE_REQUIRES_APPROVAL');
  assert.equal(calls, 0);
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'tool'), false);
});

test('a write integration runs immediately after its granted approval', async (t) => {
  let calls = 0;
  const executor = connectorExecutor({ sideEffect: 'write', capability: 'calendar.create', handler: () => { calls += 1; return { ok: true }; } });
  const { store, muse } = connectorFixture(t, [approvedWritePlan], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Create', objective: 'create event' });
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.reason, 'APPROVAL_REQUIRED');
  assert.equal(calls, 0);
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(done.status, 'done');
  assert.equal(calls, 1);
  assert.equal(done.evidence[0].connector, 'calendar');
  assert.equal(done.evidence[0].sideEffect, 'write');
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('a write separated from its approval by another step is refused', async (t) => {
  let calls = 0;
  const executor = connectorExecutor({ sideEffect: 'write', capability: 'calendar.create', handler: () => { calls += 1; return { ok: true }; } });
  const { store, muse } = connectorFixture(t, [separatedWritePlan], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Create', objective: 'create event' });
  const failed = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'WRITE_REQUIRES_APPROVAL');
  assert.equal(calls, 0);
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'tool' && x.body.tool === 'text.stats'), true);
});

test('a plan that ends in a registered integration is refused before it runs', async (t) => {
  let calls = 0;
  const executor = connectorExecutor({ handler: () => { calls += 1; return { ok: true }; } });
  const { store, muse } = connectorFixture(t, [{ objective: 'list events', steps: [listStep] }], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'List', objective: 'list events' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'INTEGRATION_NEEDS_RESPONSE');
  assert.equal(calls, 0);
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'tool'), false);
});

test('the planner is told which integrations are registered', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-con-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let seen = null;
  const executor = connectorExecutor();
  const muse = createMuse({ store, gateway: createModelGateway({ adapter: functionGateway((request) => { seen = request; return plan; }, { name: 'capture' }) }), executor });
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  assert.equal(result.status, 'done');
  assert.equal(seen.tools.some(x => x.name === 'text.stats'), true);
  assert.equal(seen.integrations.length, 1);
  assert.equal(seen.integrations[0].capability, 'calendar.list');
  assert.equal(seen.integrations[0].sideEffect, 'read');
});

test('a connector failure fails the thread with its fixed code', async (t) => {
  const executor = connectorExecutor({ handler: () => { throw Error('provider stack'); } });
  const { store, muse } = connectorFixture(t, [listPlan], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'List', objective: 'list events' });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'CONNECTOR_EXECUTION_FAILED');
  assert.equal(store.turns(scope, 't1').some(x => x.kind === 'tool'), false);
});

test('the null executor still treats an integration as waiting, not a tool denial', async (t) => {
  const { store, muse } = connectorFixture(t, [listPlan], createNullExecutor());
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'List', objective: 'list events' });
  assert.equal(result.status, 'waiting');
  assert.equal(result.capability, 'calendar.list');
  assert.equal(store.thread(scope, 't1').status, 'waiting');
});
