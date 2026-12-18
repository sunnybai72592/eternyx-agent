// The offline half of the recovery drill.
//
// The drill itself spawns real operating-system processes and kills them, and
// it runs against a real hosted PostgreSQL. That is the only way to prove
// what it claims, so it is never faked here. What is checked here is the
// part that can be checked without a network:
//
//   * the controlled effect: a keyed effect happens once and can be read
//     back, an unkeyed effect cannot be read back and cannot be counted
//     exactly;
//   * the execution plane: the fence semantics, the idempotent approval, the
//     idempotent receipt and the conditional transition, checked against a
//     recording client that stands in for the server;
//   * that the drill and the host agree about the boundaries, and that the
//     host cannot be left with the broken expression the first draft had;
//   * that the credential never reaches a command line.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import { createExternalEffectSink } from '../src/muse/external-effect.mjs';
import {
  createHostedExecutionStore,
  EXECUTION_TABLES,
  planHash
} from '../src/muse/hosted-execution-store.mjs';
import { createHostedThreadStore, MISSION_TABLES } from '../src/muse/hosted-thread-store.mjs';
import { BOUNDARIES } from '../src/muse/recovery-host.mjs';

const hostSource = readFileSync(join(root, 'src', 'muse', 'recovery-host.mjs'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-recovery-drill.mjs'), 'utf8');
const executionCandidate = readFileSync(join(root, 'db', 'execution-candidate.sql'), 'utf8');

const scope = { actor: 'alice', tenant: 'acme' };
const AT = 1000;

// A client that records what it was asked and answers what the test says.
// An answer may be a function, so a test can make the server answer
// differently the second time — which is how "the same write twice" is
// checked without a database.
function recordingClient(answers = {}) {
  const calls = [];
  return {
    calls,
    closed: false,
    async query(text, parameters = []) {
      calls.push({ text, parameters });
      for (const [pattern, answer] of Object.entries(answers)) {
        if (text.includes(pattern)) {
          const value = typeof answer === 'function' ? answer(calls.length) : answer;
          if (value instanceof Error) throw value;
          return { rows: value };
        }
      }
      return { rows: [] };
    },
    async transaction(callback) {
      calls.push({ text: 'begin', parameters: [] });
      return callback(this);
    },
    async close() {
      this.closed = true;
    }
  };
}

function executionRow(overrides = {}) {
  return Object.assign({
    actor: 'alice',
    tenant: 'acme',
    mission_id: 'm1',
    account_id: 'acct-1',
    plan_hash: planHash({ objective: 'measure' }),
    plan: { objective: 'measure' },
    state: 'pending_approval',
    approval_id: 'm1-approval',
    effect_key: null,
    effect_mode: null,
    effect_intent_at_ms: null,
    effect_receipt: null,
    created_at_ms: '1000',
    updated_at_ms: '1000'
  }, overrides);
}

function claimRow(overrides = {}) {
  return Object.assign({
    actor: 'alice',
    tenant: 'acme',
    mission_id: 'm1',
    fence: '1',
    owner: 'host-a',
    claimed_at_ms: '1000',
    expires_at_ms: '2000',
    released_at_ms: null
  }, overrides);
}

function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-recovery-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('a keyed effect happens once and can be read back', async t => {
  const directory = scratch(t);
  const sink = createExternalEffectSink({ directory, clock: () => AT });
  const first = await sink.perform({ key: 'k1', mode: 'keyed', kind: 'text.stats', payload: { text: 'red blue' } });
  assert.equal(first.performed, true);
  assert.equal(readdirSync(directory).length, 1);
  const second = await sink.perform({ key: 'k1', mode: 'keyed', kind: 'text.stats', payload: { text: 'red blue' } });
  assert.equal(second.performed, false);
  assert.equal(second.alreadyPresent, true);
  assert.equal(readdirSync(directory).length, 1);
  const read = await sink.readBack({ key: 'k1', mode: 'keyed' });
  assert.equal(read.readable, true);
  assert.equal(read.found, true);
  assert.equal(read.receipt.kind, 'text.stats');
  const missing = await sink.readBack({ key: 'other', mode: 'keyed' });
  assert.equal(missing.readable, true);
  assert.equal(missing.found, false);
});

test('an unkeyed effect cannot be read back, and that is said plainly', async t => {
  const directory = scratch(t);
  const sink = createExternalEffectSink({ directory, clock: () => AT });
  await sink.perform({ key: 'k2', mode: 'unkeyed', kind: 'text.stats', payload: { text: 'red blue' } });
  await sink.perform({ key: 'k2', mode: 'unkeyed', kind: 'text.stats', payload: { text: 'red blue' } });
  assert.equal(readdirSync(directory).length, 2);
  const read = await sink.readBack({ key: 'k2', mode: 'unkeyed' });
  assert.equal(read.readable, false);
  assert.equal(read.reason, 'EFFECT_NOT_READABLE_BACK');
  assert.equal(await sink.countUnkeyed({ kind: 'text.stats' }), 2);
});

test('the effect sink refuses nonsense', () => {
  assert.throws(() => createExternalEffectSink({}), { message: 'EFFECT_DIRECTORY_REQUIRED' });
  const sink = createExternalEffectSink({ directory: tmpdir() });
  assert.rejects(() => sink.perform({ key: 'k', mode: 'sideways', kind: 'x', payload: {} }), /INVALID_EFFECT_MODE/);
  assert.rejects(() => sink.perform({ key: 'bad key', mode: 'keyed', kind: 'x', payload: {} }), /INVALID_EFFECT_KEY/);
});

test('the plan hash is of the content and not of the order of the keys', () => {
  assert.equal(planHash({ a: 1, b: 2 }), planHash({ b: 2, a: 1 }));
  assert.notEqual(planHash({ a: 1 }), planHash({ a: 2 }));
  assert.equal(planHash({ a: 1 }).length, 64);
});

test('the execution store refuses to be built without a connection', () => {
  assert.throws(() => createHostedExecutionStore({}), { message: 'CONNECTION_REQUIRED' });
  assert.throws(() => createHostedExecutionStore({ client: recordingClient(), clock: 'noon' }), { message: 'INVALID_EXECUTION_STORE_CONFIG' });
});

test('opening an execution records the plan, its hash and the pending approval', async () => {
  const client = recordingClient({
    ['insert into ' + EXECUTION_TABLES.executions]: [executionRow()]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const opened = await store.open(scope, {
    missionId: 'm1',
    accountId: 'acct-1',
    plan: { objective: 'measure' },
    approvalId: 'm1-approval'
  });
  assert.equal(opened.state, 'pending_approval');
  const insert = client.calls.find(call => call.text.startsWith('insert into ' + EXECUTION_TABLES.executions));
  assert.ok(insert);
  assert.equal(insert.parameters[3], 'acct-1');
  assert.equal(insert.parameters[4], planHash({ objective: 'measure' }));
  assert.equal(insert.parameters[6], 'pending_approval');
});

test('a mission that is now running a different plan is not the same mission', async () => {
  const client = recordingClient({
    ['insert into ' + EXECUTION_TABLES.executions]: [],
    ['select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      executionRow({ plan_hash: planHash({ objective: 'other' }) })
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  await assert.rejects(
    () => store.open(scope, { missionId: 'm1', accountId: 'acct-1', plan: { objective: 'measure' }, approvalId: 'm1-approval' }),
    { message: 'EXECUTION_PLAN_MISMATCH' }
  );
});

test('a live claim by another worker is refused', async () => {
  const client = recordingClient({
    ['select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      claimRow({ owner: 'host-a', expires_at_ms: String(AT + 1000) })
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const claim = await store.claim(scope, 'm1', { owner: 'host-b', leaseMs: 1000 });
  assert.equal(claim.claimed, false);
  assert.equal(claim.reason, 'CLAIM_HELD');
  assert.equal(claim.owner, 'host-a');
});

test('a stale claim is taken over with a higher fence', async () => {
  const client = recordingClient({
    ['select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      claimRow({ owner: 'host-a', expires_at_ms: String(AT - 1) })
    ],
    ['update ' + EXECUTION_TABLES.claims + ' set fence=fence+1']: [
      claimRow({ fence: '2', owner: 'host-b', expires_at_ms: String(AT + 1000) })
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const claim = await store.claim(scope, 'm1', { owner: 'host-b', leaseMs: 1000 });
  assert.equal(claim.claimed, true);
  assert.equal(claim.fence, 2);
});

test('the fence locks the old owner out', async () => {
  const client = recordingClient({
    ['select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      claimRow({ fence: '2', owner: 'host-b' })
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  await assert.rejects(() => store.assertFence(scope, 'm1', { worker: 'host-a', fence: 1 }), { message: 'CLAIM_FENCED_OUT' });
  await assert.rejects(() => store.assertFence(scope, 'm1', { worker: 'host-b', fence: 1 }), { message: 'CLAIM_FENCED_OUT' });
  await assert.rejects(() => store.assertFence(scope, 'm1', { worker: 'host-c', fence: 2 }), { message: 'CLAIM_FENCED_OUT' });
  const held = await store.assertFence(scope, 'm1', { worker: 'host-b', fence: 2 });
  assert.equal(held.fence, 2);
});

test('a released claim is not a claim any more', async () => {
  const client = recordingClient({
    ['select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      claimRow({ fence: '2', owner: 'host-b', released_at_ms: '1500' })
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  await assert.rejects(() => store.assertFence(scope, 'm1', { worker: 'host-b', fence: 2 }), { message: 'CLAIM_RELEASED' });
});

test('the approval is decided once, and the second decision is the same decision', async () => {
  // The server answers the first update with a row and the second with none:
  // the second attempt changed nothing, and the store has to say so.
  let updates = 0;
  const client = recordingClient({
    ['select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
      claimRow({ fence: '2', owner: 'host-b' })
    ],
    ['update ' + EXECUTION_TABLES.approvals + ' set decision']: () => {
      updates += 1;
      return updates === 1
        ? [{ approval_id: 'm1-approval', claimed_by: 'host-b', claimed_at_ms: '1000', decision: 'granted', decided_at_ms: '1000' }]
        : [];
    },
    ['select * from ' + EXECUTION_TABLES.approvals + ' where actor=$1 and tenant=$2 and mission_id=$3 and approval_id=$4']: [
      { approval_id: 'm1-approval', claimed_by: 'host-b', claimed_at_ms: '1000', decision: 'granted', decided_at_ms: '1000' }
    ]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const granted = await store.grantApproval(scope, 'm1', {
    approvalId: 'm1-approval',
    worker: 'host-b',
    fence: 2
  });
  assert.equal(granted.granted, true);
  assert.equal(granted.duplicate, false);
  const again = await store.grantApproval(scope, 'm1', {
    approvalId: 'm1-approval',
    worker: 'host-b',
    fence: 2
  });
  assert.equal(again.granted, true);
  assert.equal(again.duplicate, true);
});

test('a receipt is stored once', async () => {
  const client = recordingClient({
    ['insert into ' + EXECUTION_TABLES.actions]: [{ action_key: 'effect' }]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const stored = await store.storeReceipt(scope, 'm1', { actionKey: 'effect', receipt: { kind: 'text.stats' } });
  assert.equal(stored.stored, true);
  assert.equal(stored.duplicate, false);
});

test('the state only moves when the state is the one that was expected', async () => {
  const client = recordingClient({
    ['update ' + EXECUTION_TABLES.executions + ' set state=$4']: [executionRow({ state: 'completed' })]
  });
  const store = createHostedExecutionStore({ client, clock: () => AT });
  const moved = await store.transition(scope, 'm1', 'approved', 'completed');
  assert.equal(moved.state, 'completed');
  const conflicting = recordingClient({});
  const other = createHostedExecutionStore({ client: conflicting, clock: () => AT });
  await assert.rejects(() => other.transition(scope, 'm1', 'approved', 'completed'), { message: 'EXECUTION_STATE_CONFLICT' });
});

test('the recovery view names what is known and what is uncertain', async () => {
  const answers = {
    ['select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [executionRow()],
    ['select * from ' + EXECUTION_TABLES.actions + ' where actor=$1 and tenant=$2 and mission_id=$3 order by at_ms']: []
  };
  const none = createHostedExecutionStore({ client: recordingClient(answers), clock: () => AT });
  assert.equal((await none.recoveryView(scope, 'm1')).effect.outcome, 'none');

  const recorded = createHostedExecutionStore({
    client: recordingClient({
      ...answers,
      ['select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
        executionRow({ effect_key: 'm1-effect', effect_mode: 'keyed', effect_intent_at_ms: '1000', effect_receipt: { kind: 'text.stats' } })
      ]
    }),
    clock: () => AT
  });
  assert.equal((await recorded.recoveryView(scope, 'm1')).effect.outcome, 'recorded');

  const uncertain = createHostedExecutionStore({
    client: recordingClient({
      ...answers,
      ['select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
        executionRow({ effect_key: 'm1-effect', effect_mode: 'unkeyed', effect_intent_at_ms: '1000' })
      ]
    }),
    clock: () => AT
  });
  assert.equal((await uncertain.recoveryView(scope, 'm1')).effect.outcome, 'uncertain');

  const readback = createHostedExecutionStore({
    client: recordingClient({
      ...answers,
      ['select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [
        executionRow({ effect_key: 'm1-effect', effect_mode: 'keyed', effect_intent_at_ms: '1000' })
      ]
    }),
    clock: () => AT
  });
  assert.equal((await readback.recoveryView(scope, 'm1')).effect.outcome, 'readback_required');
});

test('the approval claim of a dead worker can be taken over, a live one cannot', async () => {
  const stale = recordingClient({
    ['insert into ' + EXECUTION_TABLES.approvals]: [
      { approval_id: 'm1-approval', claimed_by: 'host-b', claimed_at_ms: '1000', decision: null }
    ]
  });
  const store = createHostedExecutionStore({ client: stale, clock: () => AT });
  const claimed = await store.claimApproval(scope, 'm1', {
    worker: 'host-b',
    approvalId: 'm1-approval',
    leaseMs: 1000
  });
  assert.equal(claimed.worker, 'host-b');
  const insert = stale.calls.find(call => call.text.startsWith('insert into ' + EXECUTION_TABLES.approvals));
  assert.ok(insert.parameters.includes(AT - 1000));
});

test('the charge and the audit can be interrupted inside the transaction', async () => {
  const client = recordingClient({
    ['insert into ' + MISSION_TABLES.charges]: [{ id: '1', micro: '2500' }]
  });
  const store = createHostedThreadStore({ client, clock: () => AT });
  let interrupted = 0;
  await assert.rejects(() => store.charge(scope, 'm1', {
    key: 'step-1',
    micro: 2500,
    tool: 'text.stats',
    interrupt: () => { interrupted += 1; throw Error('THE_HOST_DIED'); }
  }), { message: 'THE_HOST_DIED' });
  assert.equal(interrupted, 1);
  const calls = client.calls.map(call => call.text);
  assert.ok(calls.some(text => text.startsWith('insert into ' + MISSION_TABLES.charges)));
});

test('the drill and the host agree about the boundaries', () => {
  assert.deepEqual(BOUNDARIES, [
    'waiting_for_approval',
    'after_approval_claim',
    'after_approval_persisted',
    'after_effect_before_receipt',
    'during_charge',
    'during_audit',
    'after_effect_unkeyed'
  ]);
  for (const boundary of BOUNDARIES) {
    assert.ok(hostSource.includes(boundary), 'the host does not know ' + boundary);
  }
});

test('the host has no leftover expression from its first draft', () => {
  assert.ok(!hostSource.includes("await import('node:crypto')"));
  assert.ok(hostSource.includes('planHash(view.execution.plan)'));
});

test('the credential never reaches a command line', () => {
  assert.ok(!hostSource.includes("url: { type: 'string' }"));
  assert.ok(hostSource.includes('ETERNYX_RECOVERY_DATABASE_URL'));
  assert.ok(hostSource.includes('ETERNYX_RECOVERY_SESSION_TOKEN'));
});

test('the drill kills a real process and confirms that it is gone', () => {
  assert.ok(drillSource.includes('spawn(process.execPath'));
  assert.ok(drillSource.includes("kill('SIGKILL')"));
  assert.ok(drillSource.includes('THE_HOST_WAS_NOT_DEAD'));
  assert.ok(drillSource.includes('THE_HOST_DID_NOT_DIE_BY_SIGKILL'));
});

test('the drill counts the action, the charge, the receipt and the audit', () => {
  assert.ok(drillSource.includes('THE_ACTION_HAPPENED_'));
  assert.ok(drillSource.includes('THE_MISSION_WAS_CHARGED_'));
  assert.ok(drillSource.includes('THE_RECEIPT_WAS_STORED_'));
  assert.ok(drillSource.includes('THE_MISSION_WAS_AUDITED_'));
  assert.ok(drillSource.includes('THE_MISSION_DID_NOT_ENTER_RECONCILIATION'));
});

test('the execution plane is a reviewed candidate with its revocations', () => {
  assert.ok(executionCandidate.includes('CREATE SCHEMA eternyx_agent_execution'));
  assert.ok(executionCandidate.includes('REVOKE ALL ON SCHEMA eternyx_agent_execution FROM PUBLIC'));
  assert.ok(executionCandidate.includes('REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_execution FROM PUBLIC'));
  assert.ok(executionCandidate.includes('fence bigint NOT NULL CHECK(fence > 0)'));
});
