import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAgentPolicyStore } from '../src/agent-policy-store.mjs';
import { openAgentMissionLedger } from '../src/agent-mission-ledger.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';

const scope = { actor: 'local-operator', tenant: 'local' };
const policy = (over = {}) => ({
  policyId: 'ops-sum',
  objective: 'Add two lists',
  authorizedTools: ['math.sum'],
  maxCalls: 3,
  maxDurationMs: 60000,
  ...over
});
const call = (id = 'a', values = [1, 2]) => ({ id, name: 'math.sum', arguments: { values } });

function fixture(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-policy-store-'));
  const path = join(dir, 'policy.sqlite');
  const open = () => openAgentPolicyStore(path, { mode: 'local-rehearsal', scope, ...over });
  const store = open();
  t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, store, open };
}

function installAndApprove(store, over = {}) {
  const installed = store.install({ policy: policy(over) });
  return store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
}

test('a policy is inert until approved with the exact typed confirmation', (t) => {
  const { store } = fixture(t);
  const installed = store.install({ policy: policy() });
  assert.equal(installed.state, 'installed');
  assert.equal(store.active(), null);
  assert.equal(store.authorize(call()).reason, 'AGENT_POLICY_NO_ACTIVE_POLICY');
  assert.throws(() => store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE' }), /AGENT_POLICY_APPROVAL_REQUIRED/);
  assert.throws(() => store.approve({ id: installed.id, reviewHash: '0'.repeat(64), confirmation: 'APPROVE ' + '0'.repeat(64) }), /AGENT_POLICY_APPROVAL_REQUIRED/);
  const active = store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  assert.equal(active.state, 'active');
  assert.equal(store.active().id, installed.id);
});

test('the call budget survives a reopen and is never reset by a restart', (t) => {
  const { store, open } = fixture(t);
  const active = installAndApprove(store);
  assert.equal(store.authorize(call('a')).decision, 'approved');
  assert.equal(store.authorize(call('b')).decision, 'approved');
  assert.equal(store.active().remaining, 1);

  store.close();
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.inspect(active.id).calls, 2);
  assert.equal(reopened.inspect(active.id).remaining, 1);
  assert.equal(reopened.authorize(call('c')).decision, 'approved');
  assert.equal(reopened.authorize(call('d')).reason, 'AGENT_POLICY_CALL_BUDGET_EXHAUSTED');
  assert.equal(reopened.inspect(active.id).state, 'completed');
});

test('the expiry window is set at approval and is not extended by a reopen', (t) => {
  let time = 1000;
  const { store, open } = fixture(t, { clock: () => time });
  const active = installAndApprove(store, { maxDurationMs: 5000 });
  assert.equal(store.authorize(call('a')).decision, 'approved');
  time = 6000;
  store.close();
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.inspect(active.id).state, 'expired');
  assert.equal(reopened.authorize(call('b')).reason, 'AGENT_POLICY_NO_ACTIVE_POLICY');
  assert.equal(reopened.inspect(active.id).calls, 1);
});

test('revocation is durable', (t) => {
  const { store, open } = fixture(t);
  const active = installAndApprove(store);
  store.revoke(active.id);
  assert.equal(store.authorize(call('a')).reason, 'AGENT_POLICY_NO_ACTIVE_POLICY');
  store.close();
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.inspect(active.id).state, 'revoked');
  assert.equal(reopened.authorize(call('b')).reason, 'AGENT_POLICY_NO_ACTIVE_POLICY');
});

test('only one policy may be active at a time', (t) => {
  const { store } = fixture(t);
  installAndApprove(store);
  const second = store.install({ policy: policy({ policyId: 'ops-two' }) });
  assert.throws(() => store.approve({ id: second.id, reviewHash: second.reviewHash, confirmation: 'APPROVE ' + second.reviewHash }), /AGENT_POLICY_ALREADY_ACTIVE/);
});

test('a tool the policy does not name and malformed input are denied without spending the budget', (t) => {
  const { store } = fixture(t);
  const active = installAndApprove(store);
  assert.equal(store.authorize({ id: 'x', name: 'text.stats', arguments: { text: 'hi' } }).reason, 'AGENT_POLICY_TOOL_DENIED');
  assert.equal(store.authorize({ id: 'y', name: 'math.sum', arguments: { values: 'no' } }).reason, 'INVALID_TOOL_INPUT');
  assert.equal(store.inspect(active.id).calls, 0);
});

test('the event chain verifies and stays append-only', (t) => {
  const { store } = fixture(t);
  installAndApprove(store);
  store.authorize(call('a'));
  assert.equal(store.verify().valid, true);
  const events = store.events(10);
  assert.deepEqual(events.map(e => e.kind).reverse(), ['installed', 'approved', 'call']);
  assert.equal(events[0].kind, 'call');
});

test('a foreign scope cannot open the store', (t) => {
  const { path, store } = fixture(t);
  installAndApprove(store);
  store.close();
  assert.throws(() => openAgentPolicyStore(path, { mode: 'local-rehearsal', scope: { actor: 'other', tenant: 'local' } }), /POLICY_STORE_SCOPE_DENIED/);
});

test('the agent loop runs a multi-call objective against the durable budget', async (t) => {
  const { store } = fixture(t);
  installAndApprove(store, { maxCalls: 2 });
  let step = 0;
  const transport = {
    async complete() {
      return step++ === 0
        ? { text: null, toolCalls: [call('a', [1, 2]), call('b', [3, 4])] }
        : { text: 'Total 10', toolCalls: [] };
    }
  };
  const result = await createAgentLoop({ transport, authorizer: store, maxSteps: 3 }).run('Add two lists');
  assert.equal(result.status, 'completed');
  assert.equal(result.receipts.length, 2);
  assert.equal(store.status().policies[0].calls, 2);
  assert.equal(store.status().policies[0].state, 'completed');
});

test('a durable policy composes with the durable mission scheduler', async (t) => {
  const { dir, store } = fixture(t);
  installAndApprove(store, { maxCalls: 2 });
  const ledger = openAgentMissionLedger({ path: join(dir, 'ledger.sqlite'), scope: { actor: 'local-operator', tenant: 'local' } });
  t.after(() => ledger.close());
  let step = 0;
  const transport = {
    async complete() {
      return step++ === 0
        ? { text: null, toolCalls: [call('a', [1, 2]), call('b', [3, 4])] }
        : { text: 'Total 10', toolCalls: [] };
    }
  };
  const result = await createAgentLoop({ transport, authorizer: store, ledger, maxSteps: 3 }).run('Add two lists');
  assert.equal(result.status, 'completed');
  assert.equal(result.receipts.length, 2);
  assert.equal(result.ledger.length, 2);
  assert.ok(result.ledger.every(entry => entry.state === 'settled'));
  assert.equal(ledger.verify().valid, true);
  assert.equal(store.status().policies[0].calls, 2);
});
