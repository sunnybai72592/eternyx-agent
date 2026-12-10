import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  parseHostedConnection, resolveHostedConfiguration, planTenantIsolation,
  openHostedKeyRing, hostedReadinessReport, CONNECTION_ENV, PROJECT_ENV
} from '../src/hosted-topology.mjs';
import { rehearseTopology } from '../scripts/rehearse-hosted-topology.mjs';
import { migrationState } from '../scripts/build-hosted-migration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('a connection without transport security is refused', () => {
  assert.throws(() => parseHostedConnection('postgres://user:secret@db.example.test:5432/agent'), /HOSTED_CONNECTION_NO_TRANSPORT_SECURITY/);
  assert.throws(() => parseHostedConnection('postgres://user:secret@db.example.test:5432/agent?sslmode=disable'), /HOSTED_CONNECTION_NO_TRANSPORT_SECURITY/);
  assert.throws(() => parseHostedConnection(''), /HOSTED_CONNECTION_MISSING/);
  assert.throws(() => parseHostedConnection('https://db.example.test/agent'), /HOSTED_CONNECTION_UNSUPPORTED_SCHEME/);
  assert.throws(() => parseHostedConnection('postgres://user:secret@localhost:5432/agent?sslmode=require'), /HOSTED_CONNECTION_LOCAL/);
  assert.throws(() => parseHostedConnection('postgres://user@db.example.test:5432/agent?sslmode=require'), /HOSTED_CONNECTION_MISSING_PASSWORD/);
});

test('the resolved connection never carries the secret', () => {
  const raw = 'postgres://agent:s3cr3t@db.example.test:5432/agent_db?sslmode=verify-full&application_name=eternyx';
  const parsed = parseHostedConnection(raw);
  assert.equal(parsed.tls, 'verify-full');
  assert.equal(parsed.host, 'db.example.test');
  assert.equal(parsed.database, 'agent_db');
  assert.equal(parsed.user, 'agent');
  assert.equal(parsed.applicationName, 'eternyx');
  assert.equal(JSON.stringify(parsed).includes('s3cr3t'), false);
  assert.equal(parsed.secretPresent, true);
});

test('the configuration needs a project reference', () => {
  const env = { [CONNECTION_ENV]: 'postgres://agent:s3cr3t@db.example.test:5432/agent_db?sslmode=require' };
  assert.throws(() => resolveHostedConfiguration(env), /HOSTED_PROJECT_REF_MISSING/);
  const resolved = resolveHostedConfiguration({ ...env, [PROJECT_ENV]: 'devnstkszrtftfvcunwo' });
  assert.equal(resolved.projectRef, 'devnstkszrtftfvcunwo');
  assert.equal(resolved.tenantSchema, 'eternyx_agent_tenant');
});

test('the tenant plan refuses duplicates and malformed tenants', () => {
  const plan = planTenantIsolation([
    { tenantId: '11111111-1111-4111-8111-111111111111', slug: 'acme' },
    { tenantId: '22222222-2222-4222-8222-222222222222', slug: 'globex' }
  ]);
  assert.equal(plan.tenants.length, 2);
  assert.equal(plan.policy, 'tenant_isolation');
  assert.equal(plan.separation, 'row-level-security');
  assert.equal(plan.dedicatedSchemaPerTenant, false);
  assert.throws(() => planTenantIsolation([]), /TENANT_PLAN_EMPTY/);
  assert.throws(() => planTenantIsolation([{ tenantId: 'not-a-uuid', slug: 'acme' }]), /TENANT_ID_INVALID/);
  assert.throws(() => planTenantIsolation([{ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'Acme Co' }]), /TENANT_SLUG_INVALID/);
  assert.throws(() => planTenantIsolation([
    { tenantId: '11111111-1111-4111-8111-111111111111', slug: 'acme' },
    { tenantId: '11111111-1111-4111-8111-111111111111', slug: 'other' }
  ]), /TENANT_DUPLICATE/);
});

test('a rotated credential stops working immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-keyring-'));
  const ring = openHostedKeyRing(join(dir, 'keys.sqlite'), { mode: 'offline-rehearsal', key: randomBytes(48) });
  try {
    const issued = ring.issue('release-operator');
    assert.equal(ring.verify(issued.token).valid, true);
    const rotated = ring.rotate(issued.id);
    assert.equal(rotated.version, 2);
    // The old token is refused the moment the new version exists, not when it
    // would have expired.
    assert.throws(() => ring.verify(issued.token), /CREDENTIAL_SUPERSEDED/);
    assert.equal(ring.verify(rotated.token).valid, true);
    assert.equal(ring.verifyChain().valid, true);
  } finally { ring.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a revoked credential is refused forever', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-keyring-'));
  const ring = openHostedKeyRing(join(dir, 'keys.sqlite'), { mode: 'offline-rehearsal', key: randomBytes(48) });
  try {
    const issued = ring.issue('release-operator');
    ring.revoke(issued.id, 'operator-revoked');
    assert.throws(() => ring.verify(issued.token), /CREDENTIAL_REVOKED/);
    assert.throws(() => ring.revoke(issued.id), /CREDENTIAL_REVOKED/);
    assert.throws(() => ring.rotate(issued.id), /CREDENTIAL_REVOKED/);
    assert.equal(ring.credentials()[0].state, 'revoked');
    assert.equal(ring.verifyChain().valid, true);
    assert.ok(ring.events(10).some(e => e.kind === 'revoked'));
  } finally { ring.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a forged credential is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-keyring-'));
  const ring = openHostedKeyRing(join(dir, 'keys.sqlite'), { mode: 'offline-rehearsal', key: randomBytes(48) });
  try {
    const issued = ring.issue('release-operator');
    const forged = issued.token.slice(0, -1) + (issued.token.endsWith('0') ? '1' : '0');
    assert.throws(() => ring.verify(forged), /CREDENTIAL_SIGNATURE_INVALID/);
    assert.throws(() => ring.verify('nonsense'), /CREDENTIAL_MALFORMED/);
  } finally { ring.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the store keeps no recoverable secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-keyring-'));
  const path = join(dir, 'keys.sqlite');
  const ring = openHostedKeyRing(path, { mode: 'offline-rehearsal', key: randomBytes(48) });
  try {
    const issued = ring.issue('release-operator');
    ring.close();
    const raw = readFileSync(path);
    assert.equal(raw.includes(Buffer.from(issued.token)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the readiness report never claims a hosted deployment it did not make', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-keyring-'));
  const ring = openHostedKeyRing(join(dir, 'keys.sqlite'), { mode: 'offline-rehearsal', key: randomBytes(48) });
  try {
    const configuration = resolveHostedConfiguration({
      [CONNECTION_ENV]: 'postgres://agent:s3cr3t@db.example.test:5432/agent_db?sslmode=require',
      [PROJECT_ENV]: 'devnstkszrtftfvcunwo'
    });
    const tenantPlan = planTenantIsolation([{ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'acme' }]);
    const report = hostedReadinessReport({ configuration, tenantPlan, keyRing: ring });
    assert.equal(report.hostedVerified, false);
    assert.equal(report.state, 'partially-verified');
    const hosted = report.checks.find(c => c.id === 'hosted-deployment');
    assert.equal(hosted.state, 'unverified');
    assert.equal(report.checks.find(c => c.id === 'connection-posture').state, 'passed');
    assert.equal(report.checks.find(c => c.id === 'tenant-isolation').state, 'passed');
  } finally { ring.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the tenant candidate and its acceptance carry the reviewed posture', () => {
  const candidate = readFileSync(join(root, 'db', 'hosted-tenant-candidate.sql'), 'utf8');
  assert.match(candidate, /CREATE SCHEMA eternyx_agent_tenant;/);
  assert.match(candidate, /REVOKE ALL ON SCHEMA eternyx_agent_tenant FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(candidate, /FORCE ROW LEVEL SECURITY/);
  assert.match(candidate, /CREATE POLICY tenant_isolation/);
  assert.match(candidate, /WITH CHECK/);
  assert.doesNotMatch(candidate, /GRANT\b(?!.*REVOKE)/);
  const acceptance = readFileSync(join(root, 'db', 'hosted-tenant-acceptance.sql'), 'utf8');
  assert.match(acceptance, /BEGIN;/);
  assert.match(acceptance, /ROLLBACK;/);
  assert.match(acceptance, /tenant A wrote for tenant B/);
});

test('the tenant isolation is a generated migration with a rollback', () => {
  const state = migrationState();
  const tenant = state.find(i => i.schema === 'eternyx_agent_tenant');
  assert.ok(tenant);
  assert.equal(tenant.migration, tenant.expectedMigration);
  assert.equal(tenant.rollback, tenant.expectedRollback);
  assert.match(tenant.rollback, /DROP SCHEMA IF EXISTS eternyx_agent_tenant CASCADE;/);
});

test('the tenant separation is proved on a disposable PostgreSQL', () => {
  const result = rehearseTopology();
  if (result.status === 'skipped') return;
  assert.equal(result.status, 'passed', result.error + ' ' + (result.detail || ''));
  assert.equal(result.hostedVerified, false);
});
