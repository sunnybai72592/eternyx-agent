import test from 'node:test';
import assert from 'node:assert/strict';
import {measureHostedSystem, HOSTED_TELEMETRY_SCHEMA} from '../src/hosted-telemetry.mjs';

const scope = {actor: 'operator-a', tenant: 'tenant-a'};

function fakeClient({chain = {valid: true, brokenAt: null, reason: null, entries: 3}, leases = 2} = {}) {
  const calls = [];
  return {
    calls,
    async query(text) {
      calls.push(text);
      if (text.includes('verify_chain')) return {rows: [{chain: JSON.stringify(chain)}]};
      if (text.includes('eternyx_agent_lease.holders')) return {rows: [{n: leases}]};
      return {rows: []};
    }
  };
}

test('hosted telemetry measures the lease objective and leaves the rest unmeasured', async () => {
  const client = fakeClient();
  const measured = await measureHostedSystem({client, scope, clock: () => 1700000000000});
  assert.equal(measured.schema, HOSTED_TELEMETRY_SCHEMA);
  assert.equal(measured.measurements.length, 6);
  const lease = measured.measurements.find(entry => entry.sloId === 'lease.exclusivity');
  assert.equal(lease.state, 'measured');
  assert.equal(lease.value, 1);
  assert.equal(lease.reason, null);
  assert.equal(lease.detail.leases, 2);
  for (const entry of measured.measurements.filter(item => item.sloId !== 'lease.exclusivity')) {
    assert.equal(entry.state, 'unmeasured');
    assert.equal(entry.value, null);
    assert.equal(entry.reason, 'the store is not configured');
  }
});

test('hosted telemetry reports a broken lease chain as a measured failure', async () => {
  const client = fakeClient({chain: {valid: false, brokenAt: 4, reason: 'ENTRY_HASH_MISMATCH', entries: 4}});
  const measured = await measureHostedSystem({client, scope});
  const lease = measured.measurements.find(entry => entry.sloId === 'lease.exclusivity');
  assert.equal(lease.state, 'measured');
  assert.equal(lease.value, 0);
  assert.equal(lease.reason, 'LEASE_CHAIN_BROKEN');
});

test('hosted telemetry refuses a missing client and an invalid scope', async () => {
  await assert.rejects(() => measureHostedSystem({scope}), /CONNECTION_REQUIRED/);
  await assert.rejects(() => measureHostedSystem({client: fakeClient(), scope: {tenant: 'tenant-a'}}), /INVALID_TELEMETRY_SCOPE/);
});
