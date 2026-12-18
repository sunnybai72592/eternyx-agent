// The scope of a goal, and the gate in front of every side effect.
//
// These are the cases where the agent could have done something the person
// did not ask for: an action aimed at somebody else, an action for a
// different amount, an action the goal forbade, an action whose result was
// never actually stored. Every test here is written so that an implementation
// which checks the effect *after* it ran fails it: the handler must never be
// called for an action outside the goal.
//
// The data is disposable — a temporary store, a scripted planner and
// in-memory connectors. No live operation is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';
import { defineConnector, createConnectorRegistry, contentDigest } from '../src/muse/connectors.mjs';
import { createMuse } from '../src/muse/orchestrator.mjs';
import { deriveScope, checkActionScope } from '../src/muse/scope.mjs';
import { deriveContract } from '../src/muse/outcome.mjs';

const scope = { actor: 'acct-a', tenant: 'preview' };

function fixture(t, plans, executor = createLocalToolExecutor()) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-scope-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse };
}

// A connector whose writes are recorded, so a test can prove that a handler
// was called — or that it was not.
function recordingExecutor({ capability, sideEffect = 'write', contentField = null, handler }) {
  const calls = [];
  const connectors = createConnectorRegistry({
    connectors: [defineConnector({
      id: 'probe',
      title: 'Probe',
      capabilities: [{
        name: capability,
        sideEffect,
        description: 'Do the thing.',
        scopes: [],
        ...(contentField === null ? {} : { contentField })
      }],
      handler: async (actorScope, { input }) => {
        calls.push(structuredClone(input));
        return handler(input, calls.length);
      }
    })]
  });
  return { calls, executor: createLocalToolExecutor({ connectors }) };
}

// A temporary destination that really stores what it is given and reads it
// back, the way a draft store would.
function draftStore() {
  const drafts = new Map();
  return {
    drafts,
    save(body) {
      const id = `draft-${drafts.size + 1}`;
      const revision = 1;
      drafts.set(id, body);
      // The read-back is the point: the digest is of what was *stored*.
      const stored = drafts.get(id);
      return { destination: id, revision, contentHash: contentDigest(stored) };
    }
  };
}

const moneyPlan = (input, text = 'Sent 500 dollars to alice.') => ({
  objective: 'Send 500 dollars to alice',
  steps: [
    { id: 's1', kind: 'approval', title: 'Confirm', question: 'Send 500 dollars to alice?', risk: 'high' },
    { id: 's2', kind: 'integration', title: 'Send', capability: 'mail.send', input },
    { id: 's3', kind: 'respond', title: 'Answer', text }
  ]
});

// --- the action is checked before it runs ------------------------------------

test('an action aimed at somebody the goal never named never reaches the handler', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { muse } = fixture(t, [moneyPlan({ amount: 500, to: 'bob' })], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'THE_TARGET_CHANGED');
  assert.equal(result.verdict, 'failed');
});

test('an action for an amount the goal never named never reaches the handler', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { muse } = fixture(t, [moneyPlan({ amount: 600, to: 'alice' })], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  assert.equal(calls.length, 0);
  assert.equal(result.code, 'THE_AMOUNT_CHANGED');
});

test('the same action with the amount and the target the goal named runs exactly once', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { muse } = fixture(t, [moneyPlan({ amount: 500, to: 'alice' })], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  assert.equal(waiting.status, 'waiting');
  assert.equal(calls.length, 0);
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { amount: 500, to: 'alice' });
  assert.equal(done.verdict, 'verified');
});

test('the approval shows the destination and the amount from the trusted arguments', async (t) => {
  const { executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { store, muse } = fixture(t, [moneyPlan({ amount: 500, to: 'alice' })], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  assert.deepEqual(waiting.action.destination, ['alice']);
  assert.deepEqual(waiting.action.amount, [500]);
  const turns = store.turns(scope, 't1');
  const notice = turns.find(turn => turn.kind === 'notice');
  assert.deepEqual(notice.body.action.destination, ['alice']);
  assert.deepEqual(notice.body.action.amount, [500]);
  assert.equal(notice.body.action.capability, 'mail.send');
});

test('an action the goal forbade never reaches the handler', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const plan = {
    objective: 'Save a draft but do not send it',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Send it?', risk: 'high' },
      { id: 's2', kind: 'integration', title: 'Send', capability: 'mail.send', input: { to: 'alice' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'Sent.' }
    ]
  };
  const { muse } = fixture(t, [plan], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Save a draft but do not send it' });
  assert.equal(calls.length, 0);
  assert.equal(result.code, 'THE_GOAL_FORBIDS_THIS_ACTION');
});

test('an action the goal never asked for never reaches the handler', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const plan = {
    objective: 'Add 12 and 25',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Send it?', risk: 'high' },
      { id: 's2', kind: 'integration', title: 'Send', capability: 'mail.send', input: { to: 'alice' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'Sent.' }
    ]
  };
  const { muse } = fixture(t, [plan], executor);
  const result = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Add 12 and 25' });
  assert.equal(calls.length, 0);
  assert.equal(result.code, 'THE_ACTION_WAS_NOT_ASKED_FOR');
});

test('a consumed approval cannot be replayed and the handler is not called again', async (t) => {
  const { calls, executor } = recordingExecutor({
    capability: 'mail.send',
    handler: () => ({ destination: 'msg-1', revision: 1 })
  });
  const { muse } = fixture(t, [moneyPlan({ amount: 500, to: 'alice' })], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Send 500 dollars to alice' });
  await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(calls.length, 1);
  await assert.rejects(
    muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId }),
    /THREAD_NOT_WAITING/
  );
  assert.equal(calls.length, 1);
});

// --- a write is proved by what was stored ------------------------------------

test('a draft that stored the right content is proved', async (t) => {
  const store = draftStore();
  const { calls, executor } = recordingExecutor({
    capability: 'draft.save',
    contentField: 'body',
    handler: input => store.save(input.body)
  });
  const plan = {
    objective: 'Save a report draft',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Save the draft?', risk: 'medium' },
      { id: 's2', kind: 'integration', title: 'Save', capability: 'draft.save', input: { body: 'the report' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'The draft is saved.' }
    ]
  };
  const { muse } = fixture(t, [plan], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Save a report draft' });
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.equal(calls.length, 1);
  assert.equal(store.drafts.get('draft-1'), 'the report');
  assert.equal(done.verdict, 'verified');
});

test('a draft that stored something else is not proved', async (t) => {
  const store = draftStore();
  const { executor } = recordingExecutor({
    capability: 'draft.save',
    contentField: 'body',
    // The handler stores a different body and reports the digest of what it
    // really stored.
    handler: input => store.save(input.body.replace('report', 'summary'))
  });
  const plan = {
    objective: 'Save a report draft',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Save the draft?', risk: 'medium' },
      { id: 's2', kind: 'integration', title: 'Save', capability: 'draft.save', input: { body: 'the report' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'The draft is saved.' }
    ]
  };
  const { muse } = fixture(t, [plan], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Save a report draft' });
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.notEqual(done.verdict, 'verified');
  assert.ok(done.outcome.outstanding.some(entry => entry.reason === 'THE_STORED_CONTENT_DOES_NOT_MATCH_THE_INTENT'));
  assert.equal(store.drafts.get('draft-1'), 'the summary');
});

test('a write that confirms only a version is not proved', async (t) => {
  const { executor } = recordingExecutor({
    capability: 'draft.save',
    contentField: 'body',
    handler: () => ({ version: 1 })
  });
  const plan = {
    objective: 'Save a report draft',
    steps: [
      { id: 's1', kind: 'approval', title: 'Confirm', question: 'Save the draft?', risk: 'medium' },
      { id: 's2', kind: 'integration', title: 'Save', capability: 'draft.save', input: { body: 'the report' } },
      { id: 's3', kind: 'respond', title: 'Answer', text: 'The draft is saved.' }
    ]
  };
  const { muse } = fixture(t, [plan], executor);
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Goal', objective: 'Save a report draft' });
  const done = await muse.resume(scope, 't1', { approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId });
  assert.notEqual(done.verdict, 'verified');
  assert.ok(done.outcome.outstanding.some(entry => entry.reason === 'THE_WRITE_DID_NOT_CONFIRM_A_DESTINATION'));
});

// --- the scope is read from the goal's own words -----------------------------

test('the scope names the amount and the target the goal used', () => {
  const scopeOf = deriveScope('Send 500 dollars to alice');
  assert.equal(scopeOf.effects.length, 1);
  assert.equal(scopeOf.effects[0].capability, 'mail.send');
  assert.deepEqual(scopeOf.effects[0].numbers, [500]);
  assert.deepEqual(scopeOf.effects[0].targets, ['alice']);
});

test('a paraphrase is read the same way as the original', () => {
  const scopeOf = deriveScope('Please send 250 dollars to carol.');
  assert.equal(scopeOf.effects.length, 1);
  assert.equal(scopeOf.effects[0].capability, 'mail.send');
  assert.deepEqual(scopeOf.effects[0].numbers, [250]);
  assert.deepEqual(scopeOf.effects[0].targets, ['carol']);
  const other = deriveScope('Send $250 to Carol');
  assert.deepEqual(other.effects[0].numbers, [250]);
  assert.deepEqual(other.effects[0].targets, ['Carol']);
  // The action is matched without regard to the case of the name.
  const check = checkActionScope(scopeOf, { capability: 'mail.send', input: { amount: 250, to: 'Carol' } });
  assert.equal(check.ok, true);
});

test('a goal that forbids an action does not require it', () => {
  const contract = deriveContract('Save a draft but do not send it');
  assert.deepEqual(contract.requirements.map(item => item.id), ['draft-save']);
});

test('a question about a draft does not ask for a draft', () => {
  const contract = deriveContract('What is a draft?');
  assert.equal(contract.requirements.length, 0);
});

test('a decimal goal is an unsupported format, not a different sum', () => {
  const contract = deriveContract('Add 12.5 and 2.5');
  assert.equal(contract.requirements.length, 1);
  assert.equal(contract.requirements[0].supported, false);
  assert.deepEqual(contract.requirements[0].inputs.values, [12.5, 2.5]);
});

test('the scope check refuses an action the goal forbade and an action it never asked for', () => {
  const scopeOf = deriveScope('Save a draft but do not send it');
  const forbidden = checkActionScope(scopeOf, { capability: 'mail.send', input: { to: 'alice' } });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.code, 'THE_GOAL_FORBIDS_THIS_ACTION');
  const unasked = checkActionScope(scopeOf, { capability: 'record.delete', input: {} });
  assert.equal(unasked.ok, false);
  assert.equal(unasked.code, 'THE_ACTION_WAS_NOT_ASKED_FOR');
});

// --- the gate reads any registered capability, not a list of examples -------

test('a registered capability nobody wrote an example for is read from the goal', () => {
  const scopeOf = deriveScope('Complete the sprint', { capabilities: ['sprint.complete'] });
  assert.equal(scopeOf.effects.length, 1);
  assert.equal(scopeOf.effects[0].capability, 'sprint.complete');
  const check = checkActionScope(scopeOf, { capability: 'sprint.complete', input: {} });
  assert.equal(check.ok, true);
});

test('an unregistered capability is never inside the goal', () => {
  const scopeOf = deriveScope('Complete the sprint', { capabilities: ['mail.send'] });
  const check = checkActionScope(scopeOf, { capability: 'sprint.complete', input: {} });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'THE_ACTION_WAS_NOT_ASKED_FOR');
});

test('a goal that names the action but no amount refuses an action that carries one', () => {
  const scopeOf = deriveScope('Send the invoice', { capabilities: ['mail.send'] });
  const check = checkActionScope(scopeOf, { capability: 'mail.send', input: { amount: 500, to: 'alice' } });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'THE_AMOUNT_CHANGED');
});
