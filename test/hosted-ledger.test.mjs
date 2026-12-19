// The offline half of the hosted ledger drill.
//
// The drill itself spawns real operating-system processes and runs against a
// real hosted PostgreSQL. That is the only way to prove what it claims, so it
// is never faked here. What is checked here is the part that can be checked
// without a network:
//
//   * the hosted ledger's rules: the ceiling is established once and never
//     raised, a reservation past the ceiling is refused in the same
//     transaction that would have created it, a settlement above the
//     reservation is refused, and closing a mission settles the cost and
//     releases the remainder — checked against a recording client that stands
//     in for the server;
//   * the reconciliation: two records of the same money are compared, and a
//     difference is reported rather than hidden;
//   * that the drill and the host agree about the account, that the trail is
//     append-only, and that the credential never reaches a command line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import { createHostedCostLedger, LEDGER_TABLES, MICRO } from '../src/muse/hosted-cost-ledger.mjs';
import { reconcileHostedCost } from '../src/muse/hosted-cost-reconciliation.mjs';

const hostSource = readFileSync(join(root, 'src', 'muse', 'ledger-host.mjs'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-ledger-drill.mjs'), 'utf8');
const ledgerSource = readFileSync(join(root, 'src', 'muse', 'hosted-cost-ledger.mjs'), 'utf8');
const reconciliationSource = readFileSync(join(root, 'src', 'muse', 'hosted-cost-reconciliation.mjs'), 'utf8');
const ledgerCandidate = readFileSync(join(root, 'db', 'ledger-candidate.sql'), 'utf8');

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

function missionRow(overrides = {}) {
  return Object.assign({
    actor: 'alice',
    tenant: 'acme',
    account_id: 'acct-1',
    mission_id: 'mission-1',
    ceiling_micro: '1000000',
    reserved_micro: '0',
    settled_micro: '0',
    state: 'open',
    created_at_ms: '1000',
    updated_at_ms: '1000'
  }, overrides);
}

const missionSelect = 'select * from ' + LEDGER_TABLES.missions;

test('the ledger needs a connection and an account', () => {
  assert.throws(() => createHostedCostLedger({}), { message: 'CONNECTION_REQUIRED' });
  assert.throws(() => createHostedCostLedger({ client: recordingClient() }), { message: 'INVALID_LEDGER_ACCOUNT' });
  assert.throws(() => createHostedCostLedger({ client: recordingClient(), accountId: 'not a label' }), { message: 'INVALID_LEDGER_ACCOUNT' });
  assert.throws(() => createHostedCostLedger({ client: recordingClient(), accountId: ACCOUNT, clock: 'noon' }), { message: 'INVALID_LEDGER_CONFIG' });
});

test('a scope without an actor and a tenant is refused', async () => {
  const ledger = createHostedCostLedger({ client: recordingClient(), accountId: ACCOUNT });
  await assert.rejects(() => ledger.state({ actor: 'alice' }, 'mission-1'), { message: 'INVALID_LEDGER_SCOPE' });
  await assert.rejects(() => ledger.totals({ actor: 'alice', tenant: 'a b' }), { message: 'INVALID_LEDGER_SCOPE' });
});

test('the ceiling is established once and can never be raised', async () => {
  const client = recordingClient({ [missionSelect]: [missionRow({ ceiling_micro: '1000000' })] });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const opened = await ledger.openMission(scope, 'mission-1', 5000000);
  assert.equal(opened.ceilingMicro, 1000000);
  assert.equal(opened.state, 'open');
  // The mission already exists, so it is not inserted again.
  assert.ok(!client.calls.some(call => call.text.includes('insert into ' + LEDGER_TABLES.missions)));
});

test('a reservation past the ceiling is refused and writes nothing', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ ceiling_micro: '1000000', reserved_micro: '900000' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => ledger.reserve(scope, 'mission-1', 200000),
    { message: 'COST_LIMIT_EXCEEDED' }
  );
  assert.ok(!client.calls.some(call => call.text.includes('update ' + LEDGER_TABLES.missions)));
  assert.ok(!client.calls.some(call => call.text.includes('insert into ' + LEDGER_TABLES.charges)));
});

test('a reservation inside the ceiling is recorded in the trail', async () => {
  const client = recordingClient({ [missionSelect]: [missionRow()] });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const reserved = await ledger.reserve(scope, 'mission-1', 400000);
  assert.equal(reserved.reservedMicro, 400000);
  assert.equal(reserved.remainingMicro, 600000);
  const charge = client.calls.find(call => call.text.includes('insert into ' + LEDGER_TABLES.charges));
  assert.ok(charge, 'the reservation must be written to the trail');
  assert.ok(charge.parameters.includes(400000));
  assert.ok(charge.parameters.includes('reserved'));
});

test('a settlement above the reservation is refused', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ reserved_micro: '1000' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => ledger.settle(scope, 'mission-1', 2000),
    { message: 'SETTLEMENT_EXCEEDS_RESERVATION' }
  );
  await assert.rejects(
    () => ledger.charge(scope, 'mission-1', 2000),
    { message: 'SETTLEMENT_EXCEEDS_RESERVATION' }
  );
});

test('a mission that is not open is refused', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ state: 'settled' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  await assert.rejects(() => ledger.reserve(scope, 'mission-1', 1), { message: 'MISSION_NOT_OPEN' });
  await assert.rejects(() => ledger.charge(scope, 'mission-1', 1), { message: 'MISSION_NOT_OPEN' });
});

test('a mission that does not exist is refused', async () => {
  const client = recordingClient({ [missionSelect]: [] });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  await assert.rejects(() => ledger.reserve(scope, 'mission-1', 1), { message: 'MISSION_NOT_OPEN' });
  await assert.rejects(() => ledger.closeMission(scope, 'mission-1', 1), { message: 'MISSION_NOT_OPEN' });
});

test('closing a mission settles the cost and releases the remainder', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ reserved_micro: '1000' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const closed = await ledger.closeMission(scope, 'mission-1', 400);
  assert.equal(closed.settledMicro, 400);
  assert.equal(closed.releasedMicro, 600);
  assert.equal(closed.state, 'settled');
  const kinds = client.calls
    .filter(call => call.text.includes('insert into ' + LEDGER_TABLES.charges))
    .map(call => call.parameters.find(parameter => parameter === 'settled' || parameter === 'released'));
  assert.deepEqual(kinds, ['settled', 'released']);
});

test('releasing a mission cancels it and records the release', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ reserved_micro: '500' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const released = await ledger.release(scope, 'mission-1');
  assert.equal(released.releasedMicro, 500);
  assert.equal(released.state, 'cancelled');
});

test('the state, the totals and the missions are read from the ledger', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ reserved_micro: '100', settled_micro: '200' })],
    ['select amount_micro, kind, at_ms from ' + LEDGER_TABLES.charges]: [
      { amount_micro: '400000', kind: 'reserved', at_ms: '1000' },
      { amount_micro: '400000', kind: 'settled', at_ms: '1100' }
    ],
    'select coalesce(sum(settled_micro)': [{ spent: '400000', reserved: '0', n: '1' }],
    'select mission_id, ceiling_micro': [
      { mission_id: 'mission-1', ceiling_micro: '1000000', reserved_micro: '0', settled_micro: '400000', state: 'open' }
    ]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const state = await ledger.state(scope, 'mission-1');
  assert.equal(state.ceilingMicro, 1000000);
  assert.equal(state.reservedMicro, 100);
  assert.equal(state.settledMicro, 200);
  assert.equal(state.spentMicro, 200);
  assert.equal(state.state, 'open');
  const charges = await ledger.charges(scope, 'mission-1');
  assert.equal(charges.length, 2);
  assert.equal(charges[0].amountMicro, 400000);
  assert.equal(charges[1].kind, 'settled');
  const totals = await ledger.totals(scope);
  assert.equal(totals.spentMicro, 400000);
  assert.equal(totals.missions, 1);
  const missions = await ledger.missions(scope);
  assert.equal(missions.length, 1);
  assert.equal(missions[0].withinCeiling, true);
});

test('every read and write names the bound account', async () => {
  const client = recordingClient();
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  await ledger.state(scope, 'mission-1');
  await ledger.totals(scope);
  await ledger.missions(scope);
  await ledger.charges(scope, 'mission-1');
  for (const call of client.calls) {
    assert.ok(call.text.includes('account_id'), 'the account must be part of the statement: ' + call.text);
    assert.ok(call.parameters.includes(ACCOUNT), 'the bound account must be a parameter: ' + call.text);
  }
});

test('the trail is append-only: no charge is ever updated or deleted', async () => {
  assert.ok(!ledgerSource.includes('update ' + LEDGER_TABLES.charges));
  assert.ok(!ledgerSource.includes('delete from ' + LEDGER_TABLES.charges));
  assert.ok(!ledgerSource.includes('truncate'));
});

test('the reconciliation compares the ledger with the mission and says so when they differ', async () => {
  const client = recordingClient({
    [missionSelect]: [missionRow({ settled_micro: '400000' })]
  });
  const ledger = createHostedCostLedger({ client, accountId: ACCOUNT });
  const agreeing = await reconcileHostedCost({
    ledger,
    missionStore: { chargedMicro: async () => 400000 },
    scope,
    missionId: 'mission-1'
  });
  assert.equal(agreeing.reconciled, true);
  assert.equal(agreeing.differenceMicro, 0);
  assert.equal(agreeing.missionOpen, true);
  const differing = await reconcileHostedCost({
    ledger,
    missionStore: { chargedMicro: async () => 300000 },
    scope,
    missionId: 'mission-1'
  });
  assert.equal(differing.reconciled, false);
  assert.equal(differing.differenceMicro, 100000);
  // A mission that never opened is not reconciled.
  const empty = recordingClient({ [missionSelect]: [] });
  const nothing = createHostedCostLedger({ client: empty, accountId: ACCOUNT });
  const unopened = await reconcileHostedCost({
    ledger: nothing,
    missionStore: { chargedMicro: async () => 0 },
    scope,
    missionId: 'mission-1'
  });
  assert.equal(unopened.reconciled, false);
  assert.equal(unopened.missionOpen, false);
});

test('the reconciliation refuses a broken input', async () => {
  await assert.rejects(() => reconcileHostedCost({}), { message: 'INVALID_LEDGER' });
  await assert.rejects(() => reconcileHostedCost({ ledger: {} }), { message: 'INVALID_LEDGER' });
  await assert.rejects(
    () => reconcileHostedCost({ ledger: { state: () => null } }),
    { message: 'INVALID_MISSION_STORE' }
  );
  await assert.rejects(
    () => reconcileHostedCost({
      ledger: { state: () => null },
      missionStore: { chargedMicro: async () => 0 },
      scope: { actor: 'alice' },
      missionId: 'mission-1'
    }),
    { message: 'INVALID_MISSION_SCOPE' }
  );
});

test('the micro-USD unit is the same one the local ledger uses', () => {
  assert.equal(MICRO, 1000000);
});

test('the hosted candidate keeps the plane private to the Agent', () => {
  assert.match(ledgerCandidate, /REVOKE ALL ON SCHEMA eternyx_agent_ledger FROM PUBLIC/);
  assert.match(ledgerCandidate, /REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_ledger FROM PUBLIC/);
  assert.match(ledgerCandidate, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_ledger FROM PUBLIC/);
  assert.match(ledgerCandidate, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_ledger FROM PUBLIC/);
  assert.match(ledgerCandidate, /REVOKE ALL ON ALL ROUTINES IN SCHEMA eternyx_agent_ledger FROM PUBLIC/);
  // The object revokes must come after the objects are created, or they
  // revoke nothing.
  assert.ok(
    ledgerCandidate.lastIndexOf('REVOKE ALL ON ALL TABLES IN SCHEMA') > ledgerCandidate.lastIndexOf('CREATE '),
    'the object revokes must come after the objects are created'
  );
  assert.match(ledgerCandidate, /What this does not close/);
});

test('the hosted ledger and the drill say what they do not close', () => {
  assert.match(ledgerSource, /What this does not close/);
  assert.match(reconciliationSource, /What this does not close/);
  assert.match(drillSource, /What this does not close/);
});

test('the credential never reaches a command line', () => {
  assert.ok(!hostSource.includes("url: { type: 'string' }"));
  assert.ok(hostSource.includes('ETERNYX_LEDGER_DATABASE_URL'));
  assert.ok(hostSource.includes('ETERNYX_LEDGER_SESSION_TOKEN'));
});

test('the ledger plane is in the hosted migration plan', async () => {
  const { buildMigrations } = await import('../scripts/build-hosted-migration.mjs');
  const built = buildMigrations();
  const names = built.map(entry => entry.file);
  assert.ok(names.includes('20260106001000_agent_ledger.sql'), names.join(', '));
});
