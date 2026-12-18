// The offline half of the hosted mission plane.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * the store's mapping of intent onto reviewed SQL, checked against a
//     recording client that stands in for the server;
//   * the refusals the drill asserts, checked against the reviewed SQL, so the
//     drill cannot drift away from the contract it claims;
//   * that the orchestrator works over a store that answers with promises,
//     because a hosted store answers over the network;
//   * that the chain the hosted store writes is the chain the local store
//     writes, so the same rule verifies both.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import { createHostedThreadStore, MISSION_SCHEMA, MISSION_TABLES } from '../src/muse/hosted-thread-store.mjs';
import { turnChainHash } from '../src/muse/thread-store.mjs';
import { createMuse } from '../src/muse/orchestrator.mjs';
import { createModelGateway, scriptedGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';

const candidate = readFileSync(join(root, 'db', 'mission-candidate.sql'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-mission-drill.mjs'), 'utf8');
const storeSource = readFileSync(join(root, 'src', 'muse', 'hosted-thread-store.mjs'), 'utf8');

const scope = { actor: 'alice', tenant: 'acme' };

// A client that records what it was asked and answers what the test says.
function recordingClient(answers = {}) {
  const calls = [];
  return {
    calls,
    closed: false,
    async query(text, parameters = []) {
      calls.push({text, parameters});
      for (const [pattern, answer] of Object.entries(answers)) {
        if (text.includes(pattern)) {
          if (answer instanceof Error) throw answer;
          return {rows: answer};
        }
      }
      return {rows: []};
    },
    async transaction(callback) {
      calls.push({text: 'begin', parameters: []});
      return callback(this);
    },
    async close() {
      this.closed = true;
    }
  };
}

function missionRow(overrides = {}) {
  return Object.assign({
    mission_id: 'm1',
    thread_id: 'm1',
    actor: 'alice',
    tenant: 'acme',
    title: 'Goal',
    objective: 'measure "red blue"',
    status: 'open',
    created_at_ms: '1000',
    updated_at_ms: '1000'
  }, overrides);
}

test('a store without a connection is refused', () => {
  assert.throws(() => createHostedThreadStore({}), {message: 'CONNECTION_REQUIRED'});
  assert.throws(() => createHostedThreadStore({client: recordingClient(), clock: 'noon'}), {message: 'INVALID_THREAD_STORE_CONFIG'});
});

test('the scope is bound, never interpolated', async () => {
  const client = recordingClient({ ['select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and mission_id=$3']: [missionRow()] });
  const store = createHostedThreadStore({client});
  const found = await store.mission(scope, 'm1');
  assert.equal(found.missionId, 'm1');
  assert.equal(found.status, 'open');
  const call = client.calls[client.calls.length - 1];
  assert.deepEqual(call.parameters, ['alice', 'acme', 'm1']);
  assert.equal(call.text.includes('alice'), false);
  assert.equal(call.text.includes('acme'), false);
});

test('opening a thread is idempotent and never forks the mission', async () => {
  const client = recordingClient({
    ['insert into ' + MISSION_TABLES.missions]: [missionRow()]
  });
  const store = createHostedThreadStore({client});
  const opened = await store.openThread(scope, {threadId: 'm1', title: 'Goal', objective: 'measure "red blue"'});
  assert.equal(opened.missionId, 'm1');
  const insert = client.calls.find(call => call.text.includes('insert into ' + MISSION_TABLES.missions));
  assert.ok(insert);
  assert.match(insert.text, /on conflict \(actor,tenant,mission_id\) do nothing/);
  // The mission id is the thread id unless the caller names one.
  assert.deepEqual(insert.parameters.slice(0, 3), ['alice', 'acme', 'm1']);
});

test('a thread of another scope is invisible', async () => {
  const client = recordingClient();
  const store = createHostedThreadStore({client});
  const found = await store.thread({actor: 'bob', tenant: 'acme'}, 'm1');
  assert.equal(found, null);
  const call = client.calls[client.calls.length - 1];
  assert.deepEqual(call.parameters, ['bob', 'acme', 'm1']);
});

test('a turn is appended under a lock with the same chain rule as the local store', async () => {
  const client = recordingClient({
    ['select * from ' + MISSION_TABLES.missions]: [missionRow()],
    ['select seq,hash from ' + MISSION_TABLES.turns]: [],
    ['insert into ' + MISSION_TABLES.turns]: [{seq: '1', hash: 'x'}]
  });
  const store = createHostedThreadStore({client, clock: () => 1234});
  const turn = await store.appendTurn(scope, 'm1', {role: 'user', kind: 'goal', body: {title: 'Goal'}});
  const lock = client.calls.find(call => call.text.includes('pg_advisory_xact_lock'));
  assert.ok(lock, 'the append takes an advisory lock');
  assert.equal(lock.text.includes(scope.actor), false);
  const expected = turnChainHash('GENESIS', {role: 'user', kind: 'goal', at: 1234, seq: 1, body: JSON.stringify({title: 'Goal'})});
  assert.equal(turn.hash, expected);
  assert.equal(turn.prevHash, 'GENESIS');
  assert.equal(turn.seq, 1);
});

test('a turn that is not a record is refused', async () => {
  const client = recordingClient();
  const store = createHostedThreadStore({client});
  await assert.rejects(() => store.appendTurn(scope, 'm1', {role: 'wizard', kind: 'goal', body: {}}), /INVALID_TURN/);
  await assert.rejects(() => store.appendTurn(scope, 'm1', {role: 'user', kind: 'goal', body: {big: 'x'.repeat(70000)}}), /INVALID_TURN_BODY/);
  await assert.rejects(() => store.appendTurn(scope, 'm1', {role: 'user', kind: 'goal', body: {fn: () => {}}}), /INVALID_TURN_BODY/);
});

test('a broken chain is visible, not merely improbable', async () => {
  const client = recordingClient({
    ['select * from ' + MISSION_TABLES.missions]: [missionRow()],
    ['select * from ' + MISSION_TABLES.turns]: [
      {
        seq: '1',
        role: 'user',
        kind: 'goal',
        body: '{"title":"Goal"}',
        hash: turnChainHash('GENESIS', {role: 'user', kind: 'goal', at: 1000, seq: 1, body: '{"title":"Goal"}'}),
        prev_hash: 'GENESIS',
        at_ms: '1000'
      },
      {seq: '3', role: 'agent', kind: 'outcome', body: '{"text":"done"}', hash: 'b'.repeat(64), prev_hash: 'x', at_ms: '1001'}
    ]
  });
  const store = createHostedThreadStore({client});
  const verified = await store.verify(scope, 'm1');
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, 'SEQ_GAP');
});

test('a charge is idempotent on its key', async () => {
  const client = recordingClient({
    ['insert into ' + MISSION_TABLES.charges]: [],
    ['select * from ' + MISSION_TABLES.charges]: [{charge_key: 'step-1', tool: 'text.stats', micro: '2500', at_ms: '1000'}]
  });
  const store = createHostedThreadStore({client});
  const replay = await store.charge(scope, 'm1', {key: 'step-1', micro: 2500, tool: 'text.stats'});
  assert.equal(replay.charged, false);
  assert.equal(replay.micro, 2500);
  const insert = client.calls.find(call => call.text.includes('insert into ' + MISSION_TABLES.charges));
  assert.match(insert.text, /on conflict \(actor,tenant,mission_id,charge_key\) do nothing/);
});

test('a charge that is not a number, a key or a tool is refused', async () => {
  const client = recordingClient();
  const store = createHostedThreadStore({client});
  await assert.rejects(() => store.charge(scope, 'm1', {key: '', micro: 1, tool: 't'}), /INVALID_CHARGE_KEY/);
  await assert.rejects(() => store.charge(scope, 'm1', {key: 'k', micro: 1.5, tool: 't'}), /INVALID_CHARGE_AMOUNT/);
  await assert.rejects(() => store.charge(scope, 'm1', {key: 'k', micro: -1, tool: 't'}), /INVALID_CHARGE_AMOUNT/);
  await assert.rejects(() => store.charge(scope, 'm1', {key: 'k', micro: 1, tool: ''}), /INVALID_CHARGE_TOOL/);
});

test('an audit entry is idempotent on its key and chains', async () => {
  const client = recordingClient({
    ['select seq,hash from ' + MISSION_TABLES.audit]: [],
    ['insert into ' + MISSION_TABLES.audit]: [{seq: '1', hash: 'c'.repeat(64)}],
    ['select seq,hash,event,data from ' + MISSION_TABLES.audit]: []
  });
  const store = createHostedThreadStore({client, clock: () => 4321});
  const recorded = await store.audit(scope, 'm1', {event: 'MISSION_COMPLETED', key: 'm1:completed', data: {verdict: 'answered'}});
  assert.equal(recorded.recorded, true);
  assert.equal(recorded.seq, 1);
  const expected = turnChainHash('GENESIS', {role: 'system', kind: 'notice', at: 4321, seq: 1, body: JSON.stringify({verdict: 'answered'})});
  assert.equal(recorded.hash, expected);
});

test('the orchestrator works over a store that answers with promises', async () => {
  // A hosted store answers over the network, so every answer is a promise.
  // The orchestrator has to work over one, or the agent cannot be hosted at
  // all.
  const threads = new Map();
  const turns = new Map();
  const asyncStore = {
    async openThread(scope, input) {
      const thread = {threadId: input.threadId, actor: scope.actor, tenant: scope.tenant, title: input.title, objective: input.objective, status: 'open', createdAt: 1, updatedAt: 1};
      threads.set(input.threadId, thread);
      turns.set(input.threadId, []);
      return thread;
    },
    async thread(scope, threadId) {
      return threads.get(threadId) ?? null;
    },
    async turns(scope, threadId) {
      return turns.get(threadId) ?? [];
    },
    async appendTurn(scope, threadId, turn) {
      const list = turns.get(threadId);
      const seq = list.length + 1;
      const stored = {seq, role: turn.role, kind: turn.kind, body: turn.body, hash: 'h' + seq, prevHash: 'GENESIS', at: seq};
      list.push(stored);
      return stored;
    },
    async transition(scope, threadId, from, to) {
      const thread = threads.get(threadId);
      if (thread.status !== from) throw Error('THREAD_STATE_CONFLICT');
      thread.status = to;
      return thread;
    },
    async setStatus(scope, threadId, status) {
      threads.get(threadId).status = status;
      return threads.get(threadId);
    }
  };
  const plan = {
    objective: 'measure "red blue"',
    steps: [
      {id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: {text: 'red blue'}},
      {id: 'step-2', kind: 'respond', title: 'Answer', text: 'Measured.'}
    ]
  };
  const muse = createMuse({
    store: asyncStore,
    gateway: createModelGateway({adapter: scriptedGateway([plan])}),
    executor: createLocalToolExecutor()
  });
  const started = await muse.start(scope, {threadId: 't1', title: 'Goal', objective: 'measure "red blue"'});
  assert.equal(started.thread.threadId, 't1');
  const result = await muse.run(scope, 't1');
  assert.equal(result.status, 'done');
  assert.ok(['answered', 'verified'].includes(result.verdict));
  const status = await muse.status(scope, 't1');
  assert.equal(status.thread.status, 'done');
});

test('the reviewed SQL keeps the plane private and the drill honest', () => {
  assert.match(candidate, /CREATE SCHEMA eternyx_agent_mission/);
  assert.match(candidate, /REVOKE ALL ON SCHEMA eternyx_agent_mission FROM PUBLIC/);
  assert.match(candidate, /What this does not close/);
  assert.match(candidate, /UNIQUE \(actor,tenant,mission_id,charge_key\)/);
  assert.match(candidate, /UNIQUE \(actor,tenant,mission_id,idem_key\)/);
  assert.match(candidate, /PRIMARY KEY \(actor,tenant,mission_id,seq\)/);
  assert.match(drillSource, /What this does not close/);
  assert.match(drillSource, /host-a/);
  assert.match(drillSource, /host-b/);
  assert.match(storeSource, /What this does not close/);
  assert.match(storeSource, /MISSION_SCHEMA='eternyx_agent_mission'|MISSION_SCHEMA = 'eternyx_agent_mission'/);
});
