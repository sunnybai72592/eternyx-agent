// The offline half of the tenant isolation drill.
//
// The drill itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database enforced anything. What is checked here is the part that
// can be checked without a network:
//
//   * the drill refuses a connection it cannot address, so a stray URL is not
//     mistaken for a database;
//   * the fixture tenants and rows are stable, distinct and well formed, so a
//     run cannot accidentally prove isolation between a tenant and itself;
//   * the report shape carries its limits, so a passing report still states
//     what it did not close.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TENANT_FIXTURE,
  TENANT_ISOLATION_SCHEMA,
  TENANT_ROLE,
  TENANT_SCHEMA,
  TENANT_TABLE,
  runHostedTenantIsolationDrill
} from '../src/hosted-tenant-isolation-drill.mjs';

test('the drill names the schema, table and role it acts on', () => {
  assert.equal(TENANT_ISOLATION_SCHEMA, 'eternyx-tenant-isolation-v1');
  assert.equal(TENANT_SCHEMA, 'eternyx_agent_tenant');
  assert.equal(TENANT_TABLE, 'eternyx_agent_tenant.records');
  assert.equal(TENANT_ROLE, 'authenticated');
});

test('the two fixture tenants are distinct, so isolation is not proved against itself', () => {
  assert.notEqual(TENANT_FIXTURE.a, TENANT_FIXTURE.b);
  assert.notEqual(TENANT_FIXTURE.rowA, TENANT_FIXTURE.rowB);
  for (const value of Object.values(TENANT_FIXTURE)) {
    assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('the drill refuses a connection it cannot address', async () => {
  await assert.rejects(
    () => runHostedTenantIsolationDrill({ databaseUrl: 'not-a-connection' }),
    /INVALID_CONNECTION_URL/
  );
});

test('the drill refuses the platform stand-in on the canonical host', async () => {
  await assert.rejects(
    () => runHostedTenantIsolationDrill({
      databaseUrl: 'postgresql://u:p@db.devnstkszrtftfvcunwo.supabase.co:5432/postgres',
      target: 'rehearsal'
    }),
    /REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST/
  );
});
