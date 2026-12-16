import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway, createModelGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';
import { createMuse, expectationFor } from '../src/muse/orchestrator.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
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
  assert.deepEqual(failure.body, { stepId: 'step-1', code: 'TOOL_DENIED' });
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

test('intake is idempotent for the same thread', (t) => {
  const { store, muse } = fixture(t);
  const a = muse.start(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const b = muse.start(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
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
