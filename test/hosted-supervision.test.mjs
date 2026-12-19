// The offline half of the hosted supervision drill.
//
// The drill itself spawns real operating-system processes, kills them with
// SIGKILL and runs against a real hosted PostgreSQL. That is the only way to
// prove what it claims, so it is never faked here. What is checked here is
// the part that can be checked without a network:
//
//   * the decisions: what a crash means, what a terminal failure means, and
//     what an interruption whose outcome is unknown means;
//   * the fence: that it is monotonic, and that a displaced worker is locked
//     out rather than merely slow;
//   * the store: the account binding, the refusals, and the backoff;
//   * the supervisor's loop: that a dead worker leads to a takeover and a
//     decision, and that the decision is taken from what is known;
//   * that the drill and the host agree about the account, and that the
//     credential never reaches a command line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import {
  createHostedSupervisor,
  SUPERVISION_SCHEMA,
  SUPERVISION_STATES,
  SUPERVISION_TABLES,
  ATTEMPT_PHASES,
  ATTEMPT_OUTCOMES,
  EFFECT_MODES
} from '../src/muse/hosted-supervisor.mjs';
import { superviseAttempt } from '../src/muse/supervision-runner.mjs';
import { RETRYABLE_ERRORS, classifyFailure, retryDecision } from '../src/retry-policy.mjs';

const hostSource = readFileSync(join(root, 'src', 'muse', 'supervisor-host.mjs'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-supervision-drill.mjs'), 'utf8');
const storeSource = readFileSync(join(root, 'src', 'muse', 'hosted-supervisor.mjs'), 'utf8');
const runnerSource = readFileSync(join(root, 'src', 'muse', 'supervision-runner.mjs'), 'utf8');
const candidate = readFileSync(join(root, 'db', 'hosted-supervision-candidate.sql'), 'utf8');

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

const ITEM_ROW = {
  actor: 'alice',
  tenant: 'acme',
  account_id: ACCOUNT,
  work_item_id: 'item-1',
  kind: 'supervised-effect',
  effect_key: 'effect-1',
  effect_mode: 'keyed',
  state: 'running',
  attempts: '1',
  max_attempts: '3',
  fence_token: '1',
  worker: 'worker-a',
  lease_expires_at_ms: '9999999999999',
  next_attempt_at_ms: '0',
  last_error: null,
  receipt: null,
  created_at_ms: '1',
  updated_at_ms: '2'
};

const WORK_ITEM_SELECT = 'select * from ' + SUPERVISION_TABLES.workItems + ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4';

test('the supervisor needs a connection and an account', () => {
  assert.throws(() => createHostedSupervisor({}), { message: 'CONNECTION_REQUIRED' });
  assert.throws(() => createHostedSupervisor({ client: recordingClient() }), { message: 'INVALID_SUPERVISION_ACCOUNT' });
  assert.throws(
    () => createHostedSupervisor({ client: recordingClient(), accountId: 'not a label' }),
    { message: 'INVALID_SUPERVISION_ACCOUNT' }
  );
});

test('the states, phases and outcomes are the ones that were declared', () => {
  assert.deepEqual(SUPERVISION_STATES, [
    'pending', 'running', 'retry_wait', 'succeeded', 'failed', 'reconciliation'
  ]);
  assert.deepEqual(ATTEMPT_PHASES, ['claimed', 'effect_started', 'effect_done']);
  assert.deepEqual(ATTEMPT_OUTCOMES, ['succeeded', 'failed', 'interrupted']);
  assert.deepEqual(EFFECT_MODES, ['keyed', 'unkeyed']);
});

test('a work item is enqueued once, and the second enqueue does not reset it', async () => {
  const client = recordingClient({
    ['insert into ' + SUPERVISION_TABLES.workItems]: [],
    [WORK_ITEM_SELECT]: [ITEM_ROW]
  });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const item = await supervisor.enqueue(scope, {
    workItemId: 'item-1',
    kind: 'supervised-effect',
    effectKey: 'effect-1',
    effectMode: 'keyed'
  });
  assert.equal(item.state, 'running');
  assert.equal(item.attempts, 1);
  assert.equal(item.accountId, ACCOUNT);
});

test('an enqueue writes the item as pending, with no attempt yet', async () => {
  const client = recordingClient({
    ['insert into ' + SUPERVISION_TABLES.workItems]: [
      {
        ...ITEM_ROW,
        state: 'pending',
        attempts: '0',
        fence_token: '0',
        worker: null
      }
    ]
  });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const item = await supervisor.enqueue(scope, { workItemId: 'item-1', kind: 'supervised-effect' });
  assert.equal(item.state, 'pending');
  assert.equal(item.attempts, 0);
  const insert = client.calls.find(call => call.text.includes('insert into ' + SUPERVISION_TABLES.workItems));
  assert.ok(insert, 'the work item must be written');
  assert.ok(insert.text.includes("'pending'"));
  assert.ok(insert.parameters.includes(ACCOUNT));
});

test('a live lease held by another worker is refused', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const claim = await supervisor.claim(scope, 'item-1', { worker: 'worker-b', leaseMs: 5000 });
  assert.equal(claim.claimed, false);
  assert.equal(claim.reason, 'WORK_ITEM_HELD');
  assert.equal(claim.fenceToken, 1);
});

test('an item that is waiting for its next attempt is refused until it is due', async () => {
  const client = recordingClient({
    [WORK_ITEM_SELECT]: [{ ...ITEM_ROW, state: 'retry_wait', next_attempt_at_ms: '9999999999999' }]
  });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const claim = await supervisor.claim(scope, 'item-1', { worker: 'worker-b', leaseMs: 5000 });
  assert.equal(claim.claimed, false);
  assert.equal(claim.reason, 'WORK_ITEM_NOT_DUE');
});

test('a takeover raises the fence, and the old worker is locked out', async () => {
  const client = recordingClient({
    [WORK_ITEM_SELECT]: [{ ...ITEM_ROW, lease_expires_at_ms: '1' }]
  });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const claim = await supervisor.claim(scope, 'item-1', { worker: 'worker-b', leaseMs: 5000 });
  assert.equal(claim.claimed, true);
  assert.equal(claim.fenceToken, 2);
  const update = client.calls.find(call => call.text.includes('update ' + SUPERVISION_TABLES.workItems));
  assert.ok(update, 'the takeover must be written');
  assert.ok(update.text.includes('fence_token=$6'));
  assert.ok(update.parameters.includes('worker-b'));
  const attempt = client.calls.find(call => call.text.includes('insert into ' + SUPERVISION_TABLES.attempts));
  assert.ok(attempt, 'the attempt must be written');
});

test('a write with a stale fence is refused', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => supervisor.complete(scope, 'item-1', { worker: 'worker-a', fenceToken: 7 }),
    { message: 'SUPERVISION_FENCE_LOST' }
  );
  await assert.rejects(
    () => supervisor.markPhase(scope, 'item-1', { worker: 'worker-a', fenceToken: 7, phase: 'effect_started' }),
    { message: 'SUPERVISION_FENCE_LOST' }
  );
});

test('a failure the shared policy calls terminal is not retried', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const decision = await supervisor.fail(scope, 'item-1', {
    worker: 'worker-a',
    fenceToken: 1,
    errorCode: 'GOVERNANCE_DENIED'
  });
  assert.equal(decision.state, 'failed');
  assert.equal(decision.retry, false);
  assert.equal(decision.reason, 'TERMINAL_FAILURE');
  const update = client.calls.find(call => call.text.includes('update ' + SUPERVISION_TABLES.workItems));
  assert.ok(update.parameters.includes('GOVERNANCE_DENIED'));
});

test('a failure the shared policy calls retryable is scheduled with a backoff', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({
    client,
    accountId: ACCOUNT,
    random: () => 0.5
  });
  const decision = await supervisor.fail(scope, 'item-1', {
    worker: 'worker-a',
    fenceToken: 1,
    errorCode: 'IO_TRANSIENT'
  });
  assert.equal(decision.state, 'retry_wait');
  assert.equal(decision.retry, true);
  assert.equal(decision.delayMs, 1000);
  assert.ok(decision.nextAttemptAtMs > 0);
});

test('the retry decision is the shared one, not a private list', async () => {
  assert.equal(classifyFailure('WORKER_CRASHED'), 'retryable');
  assert.equal(classifyFailure('GOVERNANCE_DENIED'), 'terminal');
  assert.ok(RETRYABLE_ERRORS.has('WORKER_CRASHED'));
  const decision = retryDecision(1, 'WORKER_CRASHED');
  assert.equal(decision.retry, true);
});

test('an interruption whose effect is known to have happened settles the work', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const decision = await supervisor.reconcile(scope, 'item-1', {
    worker: 'worker-a',
    fenceToken: 1,
    effectPresent: true
  });
  assert.equal(decision.state, 'succeeded');
  assert.equal(decision.retry, false);
  assert.equal(decision.reason, 'EFFECT_ALREADY_PERFORMED');
});

test('an interruption whose effect is known not to have happened is rescheduled', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT, random: () => 0.5 });
  const decision = await supervisor.reconcile(scope, 'item-1', {
    worker: 'worker-a',
    fenceToken: 1,
    effectPresent: false
  });
  assert.equal(decision.state, 'retry_wait');
  assert.equal(decision.retry, true);
  assert.equal(decision.delayMs, 1000);
});

test('an interruption whose effect cannot be shown either way is never retried', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  const decision = await supervisor.reconcile(scope, 'item-1', {
    worker: 'worker-a',
    fenceToken: 1,
    effectPresent: null
  });
  assert.equal(decision.state, 'reconciliation');
  assert.equal(decision.retry, false);
  assert.equal(decision.reason, 'EFFECT_OUTCOME_UNKNOWN');
  const update = client.calls.find(call => call.text.includes('update ' + SUPERVISION_TABLES.workItems));
  assert.ok(update.parameters.includes('EFFECT_OUTCOME_UNKNOWN'));
});

test('an effect outcome that is not a fact is refused', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => supervisor.reconcile(scope, 'item-1', { worker: 'worker-a', fenceToken: 1, effectPresent: 'maybe' }),
    { message: 'INVALID_EFFECT_OUTCOME' }
  );
});

test('every read and write names the bound account', async () => {
  const client = recordingClient({ [WORK_ITEM_SELECT]: [ITEM_ROW] });
  const supervisor = createHostedSupervisor({ client, accountId: ACCOUNT });
  await supervisor.read(scope, 'item-1');
  await supervisor.attempts(scope, 'item-1');
  await supervisor.events(scope, 'item-1');
  await supervisor.enqueue(scope, { workItemId: 'item-2', kind: 'supervised-effect' });
  for (const call of client.calls) {
    if (!call.text.includes('account_id')) continue;
    assert.ok(call.parameters.includes(ACCOUNT), 'the bound account must be a parameter: ' + call.text);
  }
});

test('the supervisor loop takes over a dead worker and decides from what is known', async () => {
  const calls = [];
  const supervisor = {
    read: async () => ({ state: 'running' }),
    takeover: async (...args) => {
      calls.push(['takeover', ...args]);
      return { takenOver: true, worker: 'worker-supervisor', fenceToken: 9 };
    },
    reconcile: async (...args) => {
      calls.push(['reconcile', ...args]);
      return { state: 'succeeded', retry: false, reason: 'EFFECT_ALREADY_PERFORMED' };
    }
  };
  const decision = await superviseAttempt({
    supervisor,
    scope,
    workItemId: 'item-1',
    worker: 'worker-a',
    spawn: () => ({ done: Promise.resolve({ code: null, signal: 'SIGKILL' }) }),
    inspectEffect: async () => ({ present: true })
  });
  assert.equal(decision.outcome, 'succeeded');
  assert.equal(decision.effectPresent, true);
  assert.equal(calls[0][0], 'takeover');
  assert.equal(calls[1][0], 'reconcile');
  assert.equal(calls[1][3].effectPresent, true);
});

test('the supervisor loop does not retry what it cannot show did not happen', async () => {
  const supervisor = {
    read: async () => ({ state: 'running' }),
    takeover: async () => ({ takenOver: true, worker: 'worker-supervisor', fenceToken: 9 }),
    reconcile: async (...args) => {
      assert.equal(args[2].effectPresent, null);
      return { state: 'reconciliation', retry: false, reason: 'EFFECT_OUTCOME_UNKNOWN' };
    }
  };
  const decision = await superviseAttempt({
    supervisor,
    scope,
    workItemId: 'item-1',
    worker: 'worker-a',
    spawn: () => ({ done: Promise.resolve({ code: null, signal: 'SIGKILL' }) }),
    inspectEffect: async () => ({ present: null })
  });
  assert.equal(decision.outcome, 'reconciliation');
  assert.equal(decision.retry, false);
});

test('a worker that finished on its own is not taken over', async () => {
  let takenOver = false;
  const supervisor = {
    read: async () => ({ state: 'succeeded' }),
    takeover: async () => { takenOver = true; return { takenOver: false }; },
    reconcile: async () => ({ state: 'succeeded', retry: false })
  };
  const decision = await superviseAttempt({
    supervisor,
    scope,
    workItemId: 'item-1',
    worker: 'worker-a',
    spawn: () => ({ done: Promise.resolve({ code: 0, signal: null }) })
  });
  assert.equal(decision.outcome, 'succeeded');
  assert.equal(takenOver, false);
});

test('the hosted candidate keeps the plane private to the Agent', () => {
  assert.match(candidate, /REVOKE ALL ON SCHEMA eternyx_agent_supervision FROM PUBLIC/);
  assert.match(candidate, /REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_supervision FROM PUBLIC/);
  assert.match(candidate, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_supervision FROM PUBLIC/);
  assert.match(candidate, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_supervision FROM PUBLIC/);
  assert.match(candidate, /REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_supervision FROM PUBLIC/);
  assert.ok(
    candidate.lastIndexOf('REVOKE ALL ON ALL TABLES IN SCHEMA') > candidate.lastIndexOf('CREATE '),
    'the object revokes must come after the objects are created'
  );
  assert.match(candidate, /What this does not close/);
});

test('the supervision plane says what it does not close', () => {
  assert.match(storeSource, /What this does not close/);
  assert.match(runnerSource, /What this does not close/);
  assert.match(hostSource, /What this does not close/);
  assert.match(drillSource, /What this does not close/);
});

test('the credential never reaches a command line', () => {
  assert.ok(!hostSource.includes("url: { type: 'string' }"));
  assert.ok(hostSource.includes('ETERNYX_SUPERVISION_DATABASE_URL'));
  assert.ok(hostSource.includes('ETERNYX_SUPERVISION_SESSION_TOKEN'));
  assert.ok(!drillSource.includes("'--url'"));
});

test('the supervision plane is in the hosted migration plan', async () => {
  const { buildMigrations } = await import('../scripts/build-hosted-migration.mjs');
  const built = buildMigrations();
  const names = built.map(entry => entry.file);
  assert.ok(names.includes('20260106001200_agent_supervision.sql'), names.join(', '));
});
