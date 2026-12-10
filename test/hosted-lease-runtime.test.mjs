// The offline half of the hosted cross-host lease drill.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * the lease name rules and the tenant derivation;
//   * the store's mapping of intent onto the reviewed database functions,
//     checked against a recording client that stands in for the server;
//   * the refusal reasons the drill asserts, checked against the reviewed
//     SQL, so the drill cannot drift away from the contract it claims;
//   * the honesty of the report: what was cleaned up, and what could not be.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  HostedLeaseRefusal,
  createHostedLeaseStore,
  tenantLeaseName,
  validLeaseHolder,
  validLeaseName
} from '../src/hosted-lease-runtime.mjs';
import {PostgresError} from '../src/postgres-client.mjs';

const candidate = readFileSync(join(root, 'db', 'hosted-lease-candidate.sql'), 'utf8');
const drill = readFileSync(join(root, 'src', 'hosted-lease-runtime-drill.mjs'), 'utf8');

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
    async close() {
      this.closed = true;
    }
  };
}

test('a lease name and a holder are bounded strings', () => {
  assert.equal(validLeaseName('tenant-a:invoice-register'), true);
  assert.equal(validLeaseName(''), false);
  assert.equal(validLeaseName('a'.repeat(129)), false);
  assert.equal(validLeaseName('a b'), false);
  assert.equal(validLeaseName(null), false);
  assert.equal(validLeaseHolder('host-a'), true);
  assert.equal(validLeaseHolder('a'.repeat(65)), false);
  assert.equal(validLeaseHolder('host a'), false);
});

test('the tenant binding is derived, and a name the schema would refuse is refused here', () => {
  assert.equal(tenantLeaseName({tenant: 'acme', work: 'invoice-register'}), 'acme:invoice-register');
  assert.throws(() => tenantLeaseName({tenant: 'acme/other', work: 'x'}), /INVALID_LEASE_TENANT/);
  assert.throws(() => tenantLeaseName({tenant: 'acme', work: 'a'.repeat(61)}), /INVALID_LEASE_WORK/);
  // Two tenants never name the same lease.
  assert.notEqual(
    tenantLeaseName({tenant: 'acme', work: 'invoice-register'}),
    tenantLeaseName({tenant: 'globex', work: 'invoice-register'})
  );
});

test('the store refuses to be built without a connection', () => {
  assert.throws(() => createHostedLeaseStore({}), /CONNECTION_REQUIRED/);
});

test('the store refuses a holder and a TTL the schema would refuse', async () => {
  const client = recordingClient();
  const store = createHostedLeaseStore({client, tenant: 'acme'});
  await assert.rejects(() => store.acquire({work: 'w', holder: 'host a'}), /INVALID_LEASE_HOLDER/);
  await assert.rejects(() => store.acquire({work: 'w', holder: 'host-a', ttlSeconds: 0}), /INVALID_LEASE_TTL/);
  await assert.rejects(() => store.acquire({work: 'w', holder: 'host-a', ttlSeconds: 301}), /INVALID_LEASE_TTL/);
  // Nothing reached the database.
  assert.equal(client.calls.length, 0);
});

test('an acquisition is a call to the reviewed acquire, with the derived name', async () => {
  const client = recordingClient({
    'eternyx_agent_lease.acquire': [{
      lease: JSON.stringify({name: 'acme:work', holder: 'host-a', fence: 3, state: 'held', expiresAt: 'later'})
    }]
  });
  const store = createHostedLeaseStore({client, tenant: 'acme'});
  const lease = await store.acquire({work: 'work', holder: 'host-a', ttlSeconds: 60});
  assert.equal(lease.fence, 3);
  assert.equal(lease.state, 'held');
  const call = client.calls[0];
  assert.match(call.text, /eternyx_agent_lease\.acquire\(\$1::text,\$2::text,\$3::int\)/);
  assert.deepEqual(call.parameters, ['acme:work', 'host-a', 60]);
});

test('a renewal and a release carry the fence they were given', async () => {
  const client = recordingClient({
    'eternyx_agent_lease.renew': [{expires_at: 'later'}],
    'eternyx_agent_lease.release': [{lease: JSON.stringify({name: 'acme:work', holder: 'host-a', fence: 2, state: 'released'})}]
  });
  const store = createHostedLeaseStore({client, tenant: 'acme'});
  await store.renew({work: 'work', holder: 'host-a', fence: 2, ttlSeconds: 30});
  await store.release({work: 'work', holder: 'host-a', fence: 2});
  assert.deepEqual(client.calls[0].parameters, ['acme:work', 'host-a', 2, 30]);
  assert.deepEqual(client.calls[1].parameters, ['acme:work', 'host-a', 2]);
  await assert.rejects(() => store.renew({work: 'w', holder: 'h', fence: 0}), /INVALID_LEASE_FENCE/);
});

test('a refusal keeps the reason code the database gave', async () => {
  const client = recordingClient({
    'eternyx_agent_lease.acquire': new PostgresError({M: 'LEASE_HELD', C: 'P0001'})
  });
  const store = createHostedLeaseStore({client, tenant: 'acme'});
  await assert.rejects(
    () => store.acquire({work: 'work', holder: 'host-a', ttlSeconds: 60}),
    error => {
      assert.equal(error instanceof HostedLeaseRefusal, true);
      assert.equal(error.message, 'LEASE_HELD');
      assert.equal(error.code, 'P0001');
      return true;
    }
  );
});

test('the chain is recomputed by the database, not by this module', async () => {
  const client = recordingClient({
    'verify_chain': [{chain: JSON.stringify({valid: true, brokenAt: null, reason: null, entries: 12})}]
  });
  const store = createHostedLeaseStore({client, tenant: 'acme'});
  const chain = await store.verify();
  assert.equal(chain.valid, true);
  assert.equal(chain.entries, 12);
  assert.match(client.calls[0].text, /eternyx_agent_lease\.verify_chain\(\)/);
});

test('the drill asserts the refusals the reviewed SQL produces', () => {
  for (const reason of ['LEASE_HELD', 'LEASE_EXPIRED', 'LEASE_FENCE_LOST']) {
    assert.match(candidate, new RegExp("RAISE EXCEPTION '" + reason + "'"));
    assert.match(drill, new RegExp("expectRefusal\\(error, '" + reason + "'\\)"));
  }
  assert.match(candidate, /CREATE FUNCTION eternyx_agent_lease\.acquire/);
  assert.match(candidate, /pg_advisory_xact_lock/);
});

test('the drill never claims a hosted run it did not make', () => {
  assert.match(drill, /hostedVerified: false/);
  assert.match(drill, /report\.hostedVerified = true/);
  const verified = drill.indexOf('report.hostedVerified = true');
  const failed = drill.indexOf('hostedVerified: false');
  assert.ok(verified > failed);
});

test('the drill is honest about what it cannot clean up', () => {
  // The event log is append-only, so the drill removes the lease rows and
  // says that the events stay.
  assert.match(candidate, /CREATE TRIGGER lease_event_no_delete/);
  assert.match(candidate, /RAISE EXCEPTION 'LEASE_APPEND_ONLY'/);
  assert.match(drill, /events-appended-only/);
  assert.match(drill, /delete from eternyx_agent_lease\.leases where name=\$1::text/);
});

test('the drill says what it does not close', () => {
  assert.match(drill, /What this does not close/);
  assert.match(drill, /two hosts are two connections on one machine/);
});
