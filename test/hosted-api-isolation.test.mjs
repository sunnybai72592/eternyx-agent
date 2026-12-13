// The offline half of the API isolation drill.
//
// The drill runs against a real hosted PostgreSQL and is never exercised here,
// because a test that cannot reach the database cannot claim the database
// refused anything. What is checked here is the part that can be checked
// without a network: the roles and the representative tables are the ones the
// drill audits, and the drill refuses a connection it cannot address.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  API_ISOLATION_PROBES,
  API_ISOLATION_SCHEMA,
  API_ROLES,
  runHostedApiIsolationDrill
} from '../src/hosted-api-isolation-drill.mjs';

test('the drill audits the three API roles', () => {
  assert.equal(API_ISOLATION_SCHEMA, 'eternyx-api-isolation-v1');
  assert.deepEqual([...API_ROLES], ['anon', 'authenticated', 'service_role']);
});

test('the probes cover every Agent schema', () => {
  const schemas = API_ISOLATION_PROBES.map(probe => probe.schema).sort();
  assert.deepEqual(schemas, [
    'eternyx_agent_account',
    'eternyx_agent_lease',
    'eternyx_agent_supervised',
    'eternyx_agent_tenant'
  ]);
  for (const probe of API_ISOLATION_PROBES) {
    assert.ok(probe.table.startsWith(probe.schema + '.'), probe.table + ' is not in ' + probe.schema);
  }
});

test('the drill refuses a connection it cannot address', async () => {
  await assert.rejects(
    () => runHostedApiIsolationDrill({ databaseUrl: 'not-a-connection' }),
    /INVALID_CONNECTION_URL/
  );
});

test('the drill refuses the platform stand-in on the canonical host', async () => {
  await assert.rejects(
    () => runHostedApiIsolationDrill({
      databaseUrl: 'postgresql://u:p@db.devnstkszrtftfvcunwo.supabase.co:5432/postgres',
      target: 'rehearsal'
    }),
    /REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST/
  );
});
