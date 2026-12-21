import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedWatchState} from '../src/failure-watch-state.mjs';

function fakeClient() {
  const calls = [];
  const client = {
    calls,
    async transaction(callback) {
      return callback(client);
    },
    async query(text, parameters = []) {
      calls.push({text, parameters});
      if (text.includes('load_state')) {
        return {rows: [{state: JSON.stringify({
          tenant_id: 'tenant-a',
          actor_id: 'operator-a',
          slo_id: 'audit.integrity',
          cause_code: 'AUDIT_CHAIN_BROKEN',
          state: 'paged',
          occurrences: 2,
          pages_sent: 1,
          attempts: 1,
          first_seen_at: '2026-12-21T00:00:00.000Z',
          last_paged_at: '2026-12-21T00:00:01.000Z',
          last_attempt_at: '2026-12-21T00:00:01.000Z',
          next_attempt_at: null,
          incident_id: null
        })}]};
      }
      if (text.includes('list_state')) return {rows: [{states: '[]'}]};
      if (text.includes('save_state')) return {rows: [{state: JSON.stringify({
        tenant_id: 'tenant-a',
        actor_id: 'operator-a',
        slo_id: 'audit.integrity',
        cause_code: 'AUDIT_CHAIN_BROKEN',
        state: 'firing',
        occurrences: 1,
        pages_sent: 0,
        attempts: 1,
        first_seen_at: '2026-12-21T00:00:00.000Z',
        last_paged_at: null,
        last_attempt_at: '2026-12-21T00:00:00.000Z',
        next_attempt_at: '2026-12-21T00:01:00.000Z',
        incident_id: null
      })}]};
      if (text.includes('clear_state')) return {rows: [{removed: true}]};
      return {rows: []};
    },
    async close() {
      client.closed = true;
    }
  };
  return client;
}

test('hosted watch state binds every statement to the actor and the tenant', async () => {
  const client = fakeClient();
  const state = createHostedWatchState({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  const record = await state.get({sloId: 'audit.integrity', cause: 'AUDIT_CHAIN_BROKEN'});
  assert.equal(record.state, 'paged');
  assert.equal(record.pagesSent, 1);
  assert.equal(record.occurrences, 2);
  assert.equal(record.nextAttemptAt, null);
  assert.ok(client.calls.every(call => !call.parameters.some(value => value === undefined)));
  assert.equal(client.calls.filter(call => call.text.includes('set_config')).length, 2);
  const save = client.calls.find(call => call.text.includes('save_state'));
  assert.ok(save === undefined, 'a read does not write');
  await state.put({
    sloId: 'audit.integrity',
    cause: 'AUDIT_CHAIN_BROKEN',
    state: 'firing',
    occurrences: 1,
    pagesSent: 0,
    attempts: 1,
    firstSeenAt: 1700000000000,
    lastPagedAt: null,
    lastAttemptAt: 1700000000000,
    nextAttemptAt: 1700000060000,
    incidentId: null
  });
  const written = client.calls.find(call => call.text.includes('save_state'));
  assert.deepEqual(written.parameters.slice(0, 4), ['tenant-a', 'operator-a', 'audit.integrity', 'AUDIT_CHAIN_BROKEN']);
});

test('hosted watch state rejects an invalid scope and an invalid key', async () => {
  const client = fakeClient();
  assert.throws(() => createHostedWatchState({client, scope: {actor: 'operator'}}), /INVALID_WATCH_STATE_SCOPE/);
  const state = createHostedWatchState({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  await assert.rejects(() => state.get({sloId: 'audit integrity', cause: 'AUDIT_CHAIN_BROKEN'}), /INVALID_WATCH_STATE_KEY/);
});

test('hosted watch state acceptance proves durability across stores and tenant denial', async () => {
  const {runHostedWatchStateAcceptance} = await import('../src/hosted-watch-state-acceptance.mjs');
  const records = new Map();
  const open = async ({scope}) => ({
    async put(record) {
      records.set(scope.tenant + '|' + record.sloId + '|' + record.cause, {tenant: scope.tenant, record});
      return record;
    },
    async get({sloId, cause}) {
      const entry = records.get(scope.tenant + '|' + sloId + '|' + cause);
      return entry === undefined ? null : entry.record;
    },
    async list() {
      return [...records.values()].filter(entry => entry.tenant === scope.tenant).map(entry => entry.record);
    },
    async remove({sloId, cause}) {
      return records.delete(scope.tenant + '|' + sloId + '|' + cause);
    },
    async close() {}
  });
  const report = await runHostedWatchStateAcceptance({databaseUrl: 'postgres://rehearsal', open});
  assert.equal(report.status, 'passed');
  assert.deepEqual(Object.values(report.checks), [true, true, true, true, true, true, true]);
});
