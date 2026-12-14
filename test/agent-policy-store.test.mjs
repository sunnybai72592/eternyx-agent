import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAgentPolicyStore } from '../src/agent-policy-store.mjs';
import { openAgentMissionLedger } from '../src/agent-mission-ledger.mjs';
import { openCostLedger } from '../src/cost-ledger.mjs';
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

test('a durable priced policy enforces the money ceiling and survives a reopen', (t) => {
  const { store, open } = fixture(t);
  const installed = store.install({ policy: policy({ maxCalls: 10, costPerCallMicro: 400, maxCostMicro: 1000 }) });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  assert.equal(store.authorize(call('a')).decision, 'approved');
  assert.equal(store.authorize(call('b')).decision, 'approved');
  assert.equal(store.inspect(installed.id).costMicro, 800);
  store.close();
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.inspect(installed.id).costMicro, 800);
  assert.equal(reopened.inspect(installed.id).costRemainingMicro, 200);
  assert.equal(reopened.authorize(call('c')).reason, 'AGENT_POLICY_COST_BUDGET_EXHAUSTED');
  assert.equal(reopened.inspect(installed.id).costMicro, 800);
});

test('a durable priced policy completes when the money budget can no longer afford a call', (t) => {
  const { store } = fixture(t);
  const installed = store.install({ policy: policy({ maxCalls: 10, costPerCallMicro: 600, maxCostMicro: 1000 }) });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  assert.equal(store.authorize(call('a')).decision, 'approved');
  // 400 left, a call costs 600, so the policy is completed rather than active.
  assert.equal(store.inspect(installed.id).state, 'completed');
  assert.equal(store.authorize(call('b')).reason, 'AGENT_POLICY_COST_BUDGET_EXHAUSTED');
});

test('a v1 policy store is migrated to v2 without losing the call budget', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-policy-migrate-'));
  const path = join(dir, 'policy.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Build a v1-shaped file by hand: the same tables without cost_micro.
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE policy_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
    "INSERT INTO policy_meta VALUES(1,'{\"actor\":\"local-operator\",\"tenant\":\"local\"}',0,'" + '0'.repeat(64) + "');" +
    'CREATE TABLE policies(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,' +
    "state TEXT NOT NULL CHECK(state IN ('installed','active','revoked','expired','completed'))," +
    'installed_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,calls INTEGER NOT NULL DEFAULT 0,grants INTEGER NOT NULL DEFAULT 0) STRICT;' +
    'CREATE TABLE policy_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,policy_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;' +
    'PRAGMA application_id=1163152801; PRAGMA user_version=1;');
  db.close();
  const migrated = openAgentPolicyStore(path, { mode: 'local-rehearsal', scope });
  t.after(() => migrated.close());
  assert.equal(migrated.verify().valid, true);
  const installed = migrated.install({ policy: policy() });
  assert.equal(installed.costMicro, 0);
});

test('a priced policy charges the authoritative cost ledger and settles on revoke', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-policy-cost-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = openCostLedger(join(dir, 'cost.sqlite'));
  t.after(() => ledger.close());
  const store = openAgentPolicyStore(join(dir, 'policy.sqlite'), { mode: 'local-rehearsal', scope, costLedger: ledger });
  t.after(() => store.close());

  const installed = store.install({ policy: policy({ maxCalls: 10, costPerCallMicro: 400, maxCostMicro: 2000 }) });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });

  // Approval opens and reserves the whole money ceiling in the ledger.
  let missions = ledger.missions(scope);
  assert.equal(missions.length, 1);
  assert.equal(missions[0].reservedMicro, 2000);
  assert.equal(missions[0].settledMicro, 0);

  // Each authorized call is charged in the ledger.
  assert.equal(store.authorize(call('a')).decision, 'approved');
  assert.equal(store.authorize(call('b')).decision, 'approved');
  missions = ledger.missions(scope);
  assert.equal(missions[0].settledMicro, 800);
  assert.equal(missions[0].reservedMicro, 1200);

  // Revocation settles the spend and releases the rest.
  store.revoke(installed.id);
  missions = ledger.missions(scope);
  assert.equal(missions[0].state, 'settled');
  assert.equal(missions[0].settledMicro, 800);
  assert.equal(missions[0].reservedMicro, 0);
  assert.equal(ledger.totals(scope).spentMicro, 800);
});

test('a priced policy completes and settles the ledger when the money runs out', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-policy-cost2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = openCostLedger(join(dir, 'cost.sqlite'));
  t.after(() => ledger.close());
  const store = openAgentPolicyStore(join(dir, 'policy.sqlite'), { mode: 'local-rehearsal', scope, costLedger: ledger });
  t.after(() => store.close());

  const installed = store.install({ policy: policy({ maxCalls: 10, costPerCallMicro: 600, maxCostMicro: 1000 }) });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  assert.equal(store.authorize(call('a')).decision, 'approved');
  // 400 left but a call costs 600, so the policy completes and the ledger is
  // settled at 600 with the unused 400 released.
  const missions = ledger.missions(scope);
  assert.equal(missions[0].state, 'settled');
  assert.equal(missions[0].settledMicro, 600);
  assert.equal(missions[0].reservedMicro, 0);
});
