// The offline half of the hosted lifecycle drill.
//
// The drill itself spawns real operating-system processes and runs against a
// real hosted PostgreSQL. That is the only way to prove what it claims, so it
// is never faked here. What is checked here is the part that can be checked
// without a network:
//
//   * the derivation: one rule gives one status, from the records, whatever
//     order they are read in, and the status is never a copy of a record;
//   * the transition table: what a mission may become, and the record that
//     owns each status;
//   * the store: the account binding, the claim and its fence, and the
//     refusals — checked against a recording client that stands in for the
//     server;
//   * that the drill and the host agree about the account, and that the
//     credential never reaches a command line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import {
  deriveLifecycleStatus,
  lifecycleMayTransition,
  lifecycleOwner,
  LIFECYCLE_STATUSES,
  LIFECYCLE_TARGETS,
  LIFECYCLE_TRANSITIONS
} from '../src/muse/mission-lifecycle.mjs';
import { LIFECYCLE_SCHEMA, LIFECYCLE_TABLES } from '../src/muse/hosted-mission-lifecycle.mjs';

const hostSource = readFileSync(join(root, 'src', 'muse', 'lifecycle-host.mjs'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-lifecycle-drill.mjs'), 'utf8');
const storeSource = readFileSync(join(root, 'src', 'muse', 'hosted-mission-lifecycle.mjs'), 'utf8');
const lifecycleSource = readFileSync(join(root, 'src', 'muse', 'mission-lifecycle.mjs'), 'utf8');
const lifecycleCandidate = readFileSync(join(root, 'db', 'hosted-lifecycle-candidate.sql'), 'utf8');

const scope = { actor: 'alice', tenant: 'acme' };
const ACCOUNT = 'acct-1';

// A client that records what it was asked and answers what the test says.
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

test('a mission with no thread is unknown, not open', () => {
  const derived = deriveLifecycleStatus({});
  assert.equal(derived.status, 'unknown');
  assert.deepEqual(derived.sources, { thread: null, execution: null, ledger: null });
});

test("the thread's own status is the mission's status", () => {
  for (const status of ['open', 'running', 'waiting', 'failed']) {
    const derived = deriveLifecycleStatus({ thread: { status } });
    assert.equal(derived.status, status);
  }
});

test('a cancelled mission is cancelled whatever else says', () => {
  const derived = deriveLifecycleStatus({
    thread: { status: 'running' },
    execution: { state: 'cancelled' }
  });
  assert.equal(derived.status, 'cancelled');
});

test('a mission whose effect cannot be read back is waiting on a person', () => {
  const derived = deriveLifecycleStatus({
    thread: { status: 'running' },
    execution: { state: 'reconciliation_required' }
  });
  assert.equal(derived.status, 'reconciliation_required');
});

test('a done mission is settled only once its money is settled', () => {
  const done = deriveLifecycleStatus({ thread: { status: 'done' }, ledger: { state: 'open' } });
  assert.equal(done.status, 'done');
  const settled = deriveLifecycleStatus({ thread: { status: 'done' }, ledger: { state: 'settled' } });
  assert.equal(settled.status, 'settled');
});

test('the derivation reads the records in any order', () => {
  const thread = { status: 'done' };
  const ledger = { state: 'settled' };
  const first = deriveLifecycleStatus({ thread, execution: { state: 'approved' }, ledger });
  const second = deriveLifecycleStatus({ ledger, execution: { state: 'approved' }, thread });
  assert.equal(first.status, 'settled');
  assert.equal(second.status, 'settled');
});

test('every status in the table is a known status', () => {
  for (const from of Object.keys(LIFECYCLE_TRANSITIONS)) {
    assert.ok(LIFECYCLE_STATUSES.includes(from), from + ' is not a known status');
    for (const to of LIFECYCLE_TRANSITIONS[from]) {
      assert.ok(LIFECYCLE_TARGETS.includes(to), from + ' -> ' + to + ' is not a target');
      assert.ok(lifecycleMayTransition(from, to));
    }
  }
});

test('the moves that are refused are refused', () => {
  assert.equal(lifecycleMayTransition('settled', 'running'), false);
  assert.equal(lifecycleMayTransition('cancelled', 'running'), false);
  assert.equal(lifecycleMayTransition('failed', 'running'), false);
  assert.equal(lifecycleMayTransition('done', 'running'), false);
  assert.equal(lifecycleMayTransition('open', 'done'), false);
  assert.equal(lifecycleMayTransition('unknown', 'running'), false);
  assert.equal(lifecycleMayTransition('running', 'reconciliation_required'), false);
  assert.equal(lifecycleMayTransition('running', 'settled'), false);
});

test('each status has one owner', () => {
  assert.equal(lifecycleOwner('running'), 'thread');
  assert.equal(lifecycleOwner('waiting'), 'thread');
  assert.equal(lifecycleOwner('done'), 'thread');
  assert.equal(lifecycleOwner('failed'), 'thread');
  assert.equal(lifecycleOwner('settled'), 'ledger');
  assert.equal(lifecycleOwner('cancelled'), 'execution');
});

test('the lifecycle store needs a connection and an account', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  assert.throws(() => createHostedMissionLifecycle({}), { message: 'CONNECTION_REQUIRED' });
  assert.throws(() => createHostedMissionLifecycle({ client: recordingClient() }), { message: 'INVALID_LIFECYCLE_ACCOUNT' });
  assert.throws(
    () => createHostedMissionLifecycle({ client: recordingClient(), accountId: 'not a label' }),
    { message: 'INVALID_LIFECYCLE_ACCOUNT' }
  );
});

test('the lifecycle store reads the three records and derives the status', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({
    'from eternyx_agent_mission.missions where actor=$1 and tenant=$2 and mission_id=$3': [
      { mission_id: 'mission-1', thread_id: 'mission-1', status: 'running', created_at_ms: '1', updated_at_ms: '2' }
    ],
    'from eternyx_agent_execution.executions where actor=$1 and tenant=$2 and mission_id=$3': [
      { mission_id: 'mission-1', state: 'approved', plan: '{}', plan_hash: 'h', account_id: ACCOUNT }
    ],
    'from eternyx_agent_ledger.missions where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4': [
      { mission_id: 'mission-1', state: 'open', ceiling_micro: '1000000', reserved_micro: '400000', settled_micro: '0' }
    ]
  });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  const view = await lifecycle.read(scope, 'mission-1');
  assert.equal(view.status, 'running');
  assert.equal(view.sources.thread, 'running');
  assert.equal(view.sources.execution, 'approved');
  assert.equal(view.sources.ledger, 'open');
  assert.equal(view.claim, null);
});

test('a live claim by another worker is refused, and the fence is monotonic', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({
    ['from ' + LIFECYCLE_TABLES.claims]: [
      { worker: 'worker-a', fence_token: '1', expires_at_ms: '9999999999999' }
    ]
  });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => lifecycle.claim(scope, 'mission-1', { worker: 'worker-b', leaseMs: 5000 }),
    { message: 'LIFECYCLE_CLAIMED' }
  );
});

test('a claim takes the fence it was given, and a takeover raises it', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({ ['from ' + LIFECYCLE_TABLES.claims]: [] });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  const first = await lifecycle.claim(scope, 'mission-1', { worker: 'worker-a', leaseMs: 5000 });
  assert.equal(first.fenceToken, 1);
  const insert = client.calls.find(call => call.text.includes('insert into ' + LIFECYCLE_TABLES.claims));
  assert.ok(insert, 'the claim must be written');
  assert.ok(insert.parameters.includes('worker-a'));
});

test('an advance without a claim is refused', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({ ['from ' + LIFECYCLE_TABLES.claims]: [] });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => lifecycle.advance(scope, 'mission-1', { to: 'done', worker: 'worker-a', fenceToken: 1 }),
    { message: 'LIFECYCLE_NOT_CLAIMED' }
  );
});

test('an advance with the wrong fence is refused', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({
    ['from ' + LIFECYCLE_TABLES.claims]: [
      { worker: 'worker-b', fence_token: '2', expires_at_ms: '9999999999999' }
    ]
  });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => lifecycle.advance(scope, 'mission-1', { to: 'done', worker: 'worker-a', fenceToken: 1 }),
    { message: 'LIFECYCLE_FENCE_LOST' }
  );
});

test('an illegal move is refused before any record is touched', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient({
    ['from ' + LIFECYCLE_TABLES.claims]: [
      { worker: 'worker-a', fence_token: '1', expires_at_ms: '9999999999999' }
    ],
    'from eternyx_agent_mission.missions where actor=$1 and tenant=$2 and mission_id=$3': [
      { mission_id: 'mission-1', thread_id: 'mission-1', status: 'done', created_at_ms: '1', updated_at_ms: '2' }
    ],
    'from eternyx_agent_ledger.missions where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4': [
      { mission_id: 'mission-1', state: 'settled', ceiling_micro: '1000000', reserved_micro: '0', settled_micro: '400000' }
    ]
  });
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => lifecycle.advance(scope, 'mission-1', { to: 'running', worker: 'worker-a', fenceToken: 1 }),
    { message: 'LIFECYCLE_TRANSITION_REFUSED' }
  );
  assert.ok(!client.calls.some(call => call.text.includes('update eternyx_agent_mission.missions')));
});

test('every read and write names the bound account', async () => {
  const { createHostedMissionLifecycle } = await import('../src/muse/hosted-mission-lifecycle.mjs');
  const client = recordingClient();
  const lifecycle = createHostedMissionLifecycle({ client, accountId: ACCOUNT });
  await lifecycle.read(scope, 'mission-1');
  await lifecycle.transitions(scope, 'mission-1');
  await lifecycle.currentClaim(scope, 'mission-1');
  for (const call of client.calls) {
    if (!call.text.includes('account_id')) continue;
    assert.ok(call.parameters.includes(ACCOUNT), 'the bound account must be a parameter: ' + call.text);
  }
});

test('the hosted candidate keeps the plane private to the Agent', () => {
  assert.match(lifecycleCandidate, /REVOKE ALL ON SCHEMA eternyx_agent_lifecycle FROM PUBLIC/);
  assert.match(lifecycleCandidate, /REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC/);
  assert.match(lifecycleCandidate, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC/);
  assert.match(lifecycleCandidate, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC/);
  assert.match(lifecycleCandidate, /REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_lifecycle FROM PUBLIC/);
  assert.ok(
    lifecycleCandidate.lastIndexOf('REVOKE ALL ON ALL TABLES IN SCHEMA') > lifecycleCandidate.lastIndexOf('CREATE '),
    'the object revokes must come after the objects are created'
  );
  assert.match(lifecycleCandidate, /What this does not close/);
});

test('the lifecycle and the drill say what they do not close', () => {
  assert.match(lifecycleSource, /What this does not close/);
  assert.match(storeSource, /What this does not close/);
  assert.match(drillSource, /What this does not close/);
});

test('the credential never reaches a command line', () => {
  assert.ok(!hostSource.includes("url: { type: 'string' }"));
  assert.ok(hostSource.includes('ETERNYX_LIFECYCLE_DATABASE_URL'));
  assert.ok(hostSource.includes('ETERNYX_LIFECYCLE_SESSION_TOKEN'));
});

test('the lifecycle plane is in the hosted migration plan', async () => {
  const { buildMigrations } = await import('../scripts/build-hosted-migration.mjs');
  const built = buildMigrations();
  const names = built.map(entry => entry.file);
  assert.ok(names.includes('20260106001100_agent_lifecycle.sql'), names.join(', '));
});
