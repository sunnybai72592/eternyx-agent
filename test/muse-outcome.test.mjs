// The authoritative outcome check.
//
// These are the cases a personal agent has to get right before it can be
// trusted with anything: the goal was proved, the goal was proved *the wrong
// way*, the goal could not be done at all, or the agent claimed something that
// never happened. Every case here is written so that an implementation that
// simply believes the reply fails it.
//
// The numbers are varied on purpose and the goals are phrased differently from
// the worked example in the planner's prompt, so a check that hard-codes one
// answer cannot pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';
import { defineConnector, createConnectorRegistry } from '../src/muse/connectors.mjs';
import { runVerifiedTool } from '../src/core.mjs';
import { createMuse } from '../src/muse/orchestrator.mjs';
import { deriveContract, assessOutcome } from '../src/muse/outcome.mjs';

const scope = { actor: 'acct-a', tenant: 'preview' };
const other = { actor: 'acct-b', tenant: 'preview' };

function fixture(t, plans, executor = createLocalToolExecutor()) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-outcome-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse };
}

function connectorExecutor({ capability, sideEffect = 'write', handler }) {
  const connectors = createConnectorRegistry({
    connectors: [defineConnector({
      id: 'probe',
      title: 'Probe',
      capabilities: [{ name: capability, sideEffect, description: 'Do the thing.', scopes: [] }],
      handler
    })]
  });
  return createLocalToolExecutor({ connectors });
}

function run(t, { plans, objective, executor }) {
  const { store, muse } = fixture(t, plans, executor);
  return { store, muse, promise: muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective }) };
}

// --- 01: the goal is proved ------------------------------------------------

test('01 a goal proved by a receipt is reported as verified', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 12 and 25',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.status, 'done');
  assert.equal(result.verdict, 'verified');
  assert.equal(result.outcome.satisfied.length, 1);
  assert.equal(result.outcome.outstanding.length, 0);
  assert.equal(result.outcome.evidence.length, 1);
  assert.match(result.outcome.summary, /37/);
});

test('01 the same check works for other numbers, other wording and the other order', async (t) => {
  const { promise } = run(t, {
    objective: 'sum 40 and 2',
    plans: [{
      objective: 'sum 40 and 2',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [40, 2] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 42.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'verified');
  assert.match(result.outcome.summary, /42/);
});

test('01 the order of the numbers in the goal does not change the answer', async (t) => {
  const { promise } = run(t, {
    objective: 'add 25 and 12',
    plans: [{
      objective: 'add 25 and 12',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'verified');
});

// --- 02: the reply disagrees with the evidence ----------------------------

test('02 a reply that states another number is flagged and never presented as the result', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 12 and 25',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 99.' }
      ]
    }]
  });
  const result = await promise;
  assert.notEqual(result.verdict, 'verified');
  assert.equal(result.verdict, 'partial');
  assert.match(result.outcome.summary, /Achieved: the sum of 12 and 25 is 37/);
  assert.ok(result.outcome.contradictions.some(entry => entry.type === 'REPLY_DISAGREES_WITH_THE_EVIDENCE'));
  // The wrong number is kept as the agent's claim, not as the outcome.
  assert.equal(result.outcome.claim, 'The total is 99.');
});

// --- 03: a capability that does not exist ----------------------------------

test('03 a goal that needs a capability nobody registered is blocked and nothing is saved', async (t) => {
  const { promise } = run(t, {
    objective: 'Save a report draft',
    plans: [{
      objective: 'Save a report draft',
      steps: [{ id: 's1', kind: 'respond', title: 'Answer', text: 'Draft saved.' }]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.outcome.evidence.length, 0);
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'MISSING_CAPABILITY' && entry.capability === 'draft.save'));
  assert.match(result.outcome.summary, /draft\.save/);
  assert.ok(result.outcome.contradictions.some(entry => entry.type === 'UNSUPPORTED_CLAIM'));
  assert.equal(result.outcome.nextAction.includes('draft.save'), true);
});

test('03 a registered capability that confirms its destination does prove the save', async (t) => {
  const calls = [];
  const executor = connectorExecutor({
    capability: 'draft.save',
    sideEffect: 'write',
    handler: () => { calls.push(1); return { artifactId: 'draft-42', version: 1 }; }
  });
  const { muse } = fixture(t, [{
    objective: 'Save a report draft',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Save the draft?', risk: 'medium' },
      { id: 's2', kind: 'integration', title: 'Save', capability: 'draft.save', input: { body: 'the report' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'The draft is saved.' }
    ]
  }], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Save a report draft' });
  assert.equal(waiting.verdict, 'waiting');
  assert.equal(calls.length, 0);
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(calls.length, 1);
  assert.equal(done.verdict, 'verified');
  assert.equal(done.outcome.satisfied.length, 1);
  assert.equal(done.outcome.outstanding.length, 0);
});

// --- 04: part of the goal is proved and the rest is named ------------------

test('04 a goal that is half done is reported as partial with the missing part named', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25 and save a report draft',
    plans: [{
      objective: 'Add 12 and 25 and save a report draft',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'Done.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'partial');
  assert.equal(result.outcome.satisfied.length, 1);
  assert.equal(result.outcome.outstanding.length, 1);
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'MISSING_CAPABILITY'));
  assert.match(result.outcome.summary, /37/);
});

// --- 05: the work used different inputs -----------------------------------

test('05 a receipt that proves the wrong inputs does not prove the goal', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 12 and 25',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [10, 20] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 30.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'failed');
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'INPUT_MISMATCH'));
  assert.equal(result.outcome.satisfied.length, 0);
});

test('05 a coincidental total does not prove the goal either', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 12 and 25',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [15, 22] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'failed');
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'INPUT_MISMATCH'));
  assert.ok(result.outcome.contradictions.some(entry => entry.type === 'UNSUPPORTED_CLAIM'));
});

test('05 a goal the planner never ran at all is not proved by the reply', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 12 and 25',
      steps: [{ id: 's1', kind: 'respond', title: 'Answer', text: 'The total is 37.' }]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'failed');
  assert.equal(result.outcome.evidence.length, 0);
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'NO_EVIDENCE'));
  assert.ok(result.outcome.contradictions.some(entry => entry.type === 'UNSUPPORTED_CLAIM'));
});

// --- 06: an approval is not proof of an effect ----------------------------

test('06 an approval without a receipt does not prove the deletion', async (t) => {
  const { muse } = fixture(t, [{
    objective: 'Delete the record',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Delete the record?', risk: 'high' },
      { id: 's2', kind: 'respond', title: 'Answer', text: 'Deleted.' }
    ]
  }]);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Delete the record' });
  assert.equal(waiting.verdict, 'waiting');
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.notEqual(done.verdict, 'verified');
  assert.equal(done.outcome.evidence.length, 0);
  assert.ok(done.outcome.outstanding.some(entry => entry.id === 'record-delete'));
  assert.ok(done.outcome.contradictions.some(entry => entry.type === 'UNSUPPORTED_CLAIM'));
  assert.match(done.outcome.summary, /Outstanding/);
});

test('06 a registered effect that never ran is a failure, not a success', async (t) => {
  const calls = [];
  const executor = connectorExecutor({
    capability: 'record.delete',
    sideEffect: 'write',
    handler: () => { calls.push(1); return { artifactId: 'record-9' }; }
  });
  const { muse } = fixture(t, [{
    objective: 'Delete the record',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Delete the record?', risk: 'high' },
      { id: 's2', kind: 'respond', title: 'Answer', text: 'Deleted.' }
    ]
  }], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Delete the record' });
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(calls.length, 0);
  assert.equal(done.verdict, 'failed');
  assert.ok(done.outcome.outstanding.some(entry => entry.reason === 'EFFECT_NOT_PERFORMED'));
});

// --- 07: evidence from somewhere else is not evidence ----------------------

test('07 a thread of another account cannot be read at all', async (t) => {
  const { muse } = fixture(t, [{
    objective: 'Add 12 and 25',
    steps: [
      { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
      { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
    ]
  }]);
  await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Add 12 and 25' });
  assert.equal(await muse.status(other, 't1'), null);
});

test('07 evidence bound to another plan is rejected and the goal stays unproved', () => {
  const objective = 'Add 12 and 25';
  const contract = deriveContract(objective);
  const receipt = runVerifiedTool('math.sum', { values: [12, 25] }, 's1');
  const steps = [{ id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } }];
  const stale = assessOutcome({
    objective,
    contract,
    steps,
    receipts: [{ stepId: 's1', tool: 'math.sum', status: 'verified', planDigest: 'a'.repeat(64), receipt }],
    planDigest: 'b'.repeat(64)
  });
  assert.equal(stale.verdict, 'failed');
  assert.ok(stale.rejected.some(entry => entry.reason === 'EVIDENCE_BELONGS_TO_ANOTHER_PLAN'));
  assert.equal(stale.satisfied.length, 0);
  const retained = assessOutcome({
    objective,
    contract,
    steps,
    receipts: [{ stepId: 's1', tool: 'math.sum', status: 'verified', planDigest: 'b'.repeat(64), receipt }],
    planDigest: 'b'.repeat(64)
  });
  assert.equal(retained.verdict, 'verified');
  assert.equal(retained.satisfied.length, 1);
});

test('07 a receipt for another goal does not prove this one', async (t) => {
  const { promise } = run(t, {
    objective: 'Add 12 and 25',
    plans: [{
      objective: 'Add 1 and 2',
      steps: [
        { id: 's1', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [1, 2] } },
        { id: 's2', kind: 'respond', title: 'Answer', text: 'The total is 3.' }
      ]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'failed');
  assert.ok(result.outcome.outstanding.some(entry => entry.reason === 'INPUT_MISMATCH'));
});

// --- 08: the operation changed after the approval --------------------------

test('08 an effect that ran on another amount does not prove the request', async (t) => {
  let calls = 0;
  const executor = connectorExecutor({
    capability: 'mail.send',
    sideEffect: 'write',
    handler: () => { calls += 1; return { destination: 'msg-1', revision: 1 }; }
  });
  const { muse } = fixture(t, [{
    objective: 'Send 500 dollars to alice',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Send 500 dollars to alice?', risk: 'high' },
      { id: 's2', kind: 'integration', title: 'Send', capability: 'mail.send', input: { amount: 600, to: 'alice' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'Sent 500 dollars to alice.' }
    ]
  }], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  // The plan would have sent 600 dollars and the goal named 500, so the run
  // is refused before anybody is asked to approve it: the mismatch is caught
  // before the question, and the handler is never reached.
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'THE_AMOUNT_CHANGED');
  assert.equal(calls, 0);
  assert.equal(result.approvalId, undefined);
  const turns = (await muse.status(scope, 't1')).turns;
  assert.equal(turns.some(turn => turn.kind === 'notice' && turn.body?.reason === 'APPROVAL_REQUIRED'), false);
});

test('08 the same effect with the amount the goal named does prove it', async (t) => {
  const executor = connectorExecutor({
    capability: 'mail.send',
    sideEffect: 'write',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { muse } = fixture(t, [{
    objective: 'Send 500 dollars to alice',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Send 500 dollars to alice?', risk: 'high' },
      { id: 's2', kind: 'integration', title: 'Send', capability: 'mail.send', input: { amount: 500, to: 'alice' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'Sent 500 dollars to alice.' }
    ]
  }], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(done.verdict, 'verified');
  assert.equal(done.outcome.satisfied.length, 1);
});

// --- 09: an ordinary question ----------------------------------------------

test('09 an ordinary question is answered and fabricates nothing', async (t) => {
  const { promise } = run(t, {
    objective: 'What is the capital of France?',
    plans: [{
      objective: 'What is the capital of France?',
      steps: [{ id: 's1', kind: 'respond', title: 'Answer', text: 'Paris.' }]
    }]
  });
  const result = await promise;
  assert.equal(result.verdict, 'answered');
  assert.equal(result.outcome.evidence.length, 0);
  assert.equal(result.outcome.satisfied.length, 0);
  assert.equal(result.outcome.outstanding.length, 0);
  assert.equal(result.outcome.contradictions.length, 0);
});

// --- the contract itself ----------------------------------------------------

test('the contract is derived from the goal and never from the plan', () => {
  const contract = deriveContract('Add 12 and 25');
  assert.equal(contract.requirements.length, 1);
  assert.equal(contract.requirements[0].tool, 'math.sum');
  assert.deepEqual(contract.requirements[0].inputs.values, [12, 25]);
  assert.deepEqual(contract.requirements[0].expected, { sum: 37 });
  const question = deriveContract('What is the capital of France?');
  assert.equal(question.requirements.length, 0);
  const save = deriveContract('Save a report draft');
  assert.equal(save.requirements[0].kind, 'effect');
  assert.equal(save.requirements[0].capability, 'draft.save');
});

test('the outcome check refuses a malformed request', () => {
  assert.throws(() => assessOutcome({}), /INVALID_MUSE_OBJECTIVE/);
  assert.throws(() => assessOutcome({ objective: 'x', contract: {}, steps: [], receipts: [] }), /INVALID_MUSE_CONTRACT/);
});
