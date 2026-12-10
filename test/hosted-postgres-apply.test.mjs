import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {applyHostedMigrations, CONFIRMATIONS, migrationPlan} from '../scripts/apply-hosted-migration.mjs';
import {
  canonicalProjectRef,
  hostedConnection,
  identifyTarget,
  redactEndpoint,
  resolveHostedEnvironment,
  transportPolicy
} from '../src/hosted-connection.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function credential() {
  return ['pw', 'abc', '123'].join('-');
}

function localPostgresBinaries() {
  const candidates = [
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
    '/usr/lib/postgresql/14/bin',
    '/usr/pgsql-17/bin'
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl')) && existsSync(join(dir, 'psql'))) return dir;
  }
  return null;
}

test('a connection URL becomes PG variables and never a command argument', () => {
  const url = 'postgresql://' + 'owner' + ':' + credential() + '@db.example.test:5432/agent_db?sslmode=require';
  const {env, host, port, database} = hostedConnection(url);
  assert.equal(host, 'db.example.test');
  assert.equal(port, '5432');
  assert.equal(database, 'agent_db');
  assert.equal(env.PGHOST, 'db.example.test');
  assert.equal(env.PGDATABASE, 'agent_db');
  assert.equal(env.PGPASSWORD, credential());
  assert.equal(Object.keys(env).some(key => key === 'DATABASE_URL'), false);
  // The transport is decided by the policy, not by the connection string.
  assert.equal(env.PGSSLMODE, undefined);
});

test('the printed endpoint never contains the credential or the user', () => {
  const url = 'postgresql://' + 'owner' + ':' + credential() + '@db.example.test:5432/agent_db?sslmode=require';
  const endpoint = redactEndpoint(url);
  assert.equal(endpoint, 'db.example.test:5432/agent_db');
  assert.doesNotMatch(endpoint, new RegExp(credential()));
  assert.doesNotMatch(endpoint, /owner/);
});

test('a malformed connection URL is refused', () => {
  assert.throws(() => hostedConnection('not-a-url'), /INVALID_CONNECTION_URL/);
  assert.throws(() => hostedConnection('postgresql://host-only'), /INVALID_CONNECTION_URL/);
});

test('the canonical project is identified by reference, from the host or the pooled user', () => {
  const ref = canonicalProjectRef();
  assert.match(ref, /^[a-z0-9]{10,40}$/);
  const direct = identifyTarget('postgresql://postgres:pw@db.' + ref + '.supabase.co:5432/postgres');
  assert.equal(direct.kind, 'supabase-direct');
  assert.equal(direct.projectRef, ref);
  const pooled = identifyTarget('postgresql://postgres.' + ref + ':pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres');
  assert.equal(pooled.kind, 'supabase-pooled');
  assert.equal(pooled.projectRef, ref);
  const other = identifyTarget('postgresql://postgres:pw@db.abcdefghijklmnopqrstuvwxyz.supabase.co:5432/postgres');
  assert.equal(other.kind, 'supabase-direct');
  assert.notEqual(other.projectRef, ref);
  assert.equal(identifyTarget('postgresql://u:p@db.example.test:5432/agent').kind, 'other');
});

test('another project, and any other host, are refused for the canonical target', () => {
  assert.throws(() => resolveHostedEnvironment({
    target: 'supabase',
    url: 'postgresql://postgres:pw@db.abcdefghijklmnopqrstuvwxyz.supabase.co:5432/postgres'
  }), /CANONICAL_PROJECT_REQUIRED/);
  assert.throws(() => resolveHostedEnvironment({
    target: 'supabase',
    url: 'postgresql://owner:pw@db.example.test:5432/agent_db'
  }), /CANONICAL_TARGET_REQUIRED/);
});

test('the platform stand-in is refused on the canonical host', () => {
  const ref = canonicalProjectRef();
  assert.throws(() => resolveHostedEnvironment({
    target: 'rehearsal',
    url: 'postgresql://postgres.' + ref + ':pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres'
  }), /REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST/);
});

test('a managed connection is verified against a named trust anchor and never downgraded', () => {
  const ref = canonicalProjectRef();
  const pooled = resolveHostedEnvironment({
    target: 'supabase',
    url: 'postgresql://postgres.' + ref + ':pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=disable'
  });
  // The connection string asked for no verification; the policy decided.
  assert.equal(pooled.transport.sslmode, 'verify-full');
  assert.equal(pooled.transport.encrypted, true);
  assert.ok(String(pooled.env.PGSSLROOTCERT).endsWith('supabase-prod-ca-2021.crt'));
  assert.equal(existsSync(pooled.env.PGSSLROOTCERT), true);
  const rehearsal = resolveHostedEnvironment({
    target: 'rehearsal',
    url: 'postgresql://owner:pw@ep.example.test:5432/agent?sslmode=allow'
  });
  assert.equal(rehearsal.transport.sslmode, 'verify-full');
  assert.equal(rehearsal.transport.encrypted, true);
});

test('a Unix socket has no network path and is the only unencrypted case', () => {
  const policy = transportPolicy({target: 'rehearsal', identification: {host: '/tmp/socket', kind: 'other'}});
  assert.equal(policy.sslmode, 'disable');
  assert.equal(policy.encrypted, false);
});

test('the plan separates the platform stand-in from the canonical project', () => {
  const rehearsal = migrationPlan('rehearsal');
  const canonical = migrationPlan('supabase');
  assert.deepEqual(rehearsal.prelude, ['db/hosted-rehearsal-fixture.sql']);
  assert.deepEqual(canonical.prelude, []);
  // The canonical path identifies the platform before it creates anything.
  assert.deepEqual(canonical.precheck, ['db/hosted-platform-identity.sql']);
  assert.equal(rehearsal.migrations.length, canonical.migrations.length);
  assert.ok(rehearsal.migrations.length >= 4);
  for (const file of canonical.migrations) assert.match(file, /^\d{14}_/);
});

test('the verification set is the hosted evidence, not the local fixture', () => {
  const plan = migrationPlan('rehearsal');
  assert.ok(plan.verify.includes('db/hosted-preflight.sql'));
  assert.ok(plan.verify.includes('db/hosted-tenant-acceptance.sql'));
  assert.ok(plan.verify.includes('db/hosted-lease-acceptance.sql'));
  assert.ok(plan.verify.includes('db/supervised-acceptance.sql'));
  assert.equal(plan.verify.includes('db/account-acceptance.sql'), false);
});

test('an unknown target is refused', () => {
  assert.throws(() => migrationPlan('somewhere-else'), /UNKNOWN_TARGET/);
});

test('the migration is refused without the exact confirmation', () => {
  assert.throws(() => applyHostedMigrations({
    target: 'rehearsal',
    url: 'postgresql://' + 'owner' + ':' + credential() + '@db.example.test:5432/agent_db',
    confirm: 'yes'
  }), /MIGRATION_CONFIRMATION_REQUIRED/);
});

test('a dry run states the steps without touching the database', () => {
  const report = applyHostedMigrations({
    target: 'rehearsal',
    url: 'postgresql://' + 'owner' + ':' + credential() + '@db.example.test:5432/agent_db',
    confirm: CONFIRMATIONS.rehearsal,
    dryRun: true
  });
  assert.equal(report.status, 'planned');
  assert.equal(report.steps[0], 'db/hosted-rehearsal-fixture.sql');
  assert.ok(report.steps.some(s => s.startsWith('supabase/migrations/')));
  assert.ok(report.steps.includes('db/hosted-tenant-acceptance.sql'));
  assert.doesNotMatch(JSON.stringify(report), new RegExp(credential()));
});

test('the migrations apply, verify and roll back on a real PostgreSQL', {skip: !localPostgresBinaries() && 'no local PostgreSQL server binaries'}, () => {
  const bin = localPostgresBinaries();
  const data = mkdtempSync(join(tmpdir(), 'eternyx-hosted-apply-'));
  const socket = mkdtempSync(join(tmpdir(), 'eternyx-hosted-apply-sock-'));
  const port = '55439';
  const env = {...process.env, PGHOST: socket, PGPORT: port, PGUSER: 'postgres', PGDATABASE: 'postgres'};
  const run = (binary, args, options = {}) => execFileSync(join(bin, binary), args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options});
  try {
    run('initdb', ['-D', data, '-U', 'postgres', '--auth=trust', '--no-sync', '-E', 'UTF8', '--locale=C'], {env});
    run('pg_ctl', ['-D', data, '-l', join(data, 'server.log'), '-o', `-k ${socket} -p ${port} -c listen_addresses=''`, '-w', 'start'], {env, stdio: 'ignore'});
    const url = 'postgresql:///postgres?host=' + encodeURIComponent(socket) + '&port=' + port + '&user=postgres';
    const applied = applyHostedMigrations({
      target: 'rehearsal',
      url,
      confirm: CONFIRMATIONS.rehearsal,
      psql: join(bin, 'psql')
    });
    assert.equal(applied.status, 'passed', JSON.stringify(applied.steps));
    assert.equal(applied.schemas.length, 4);
    assert.equal(applied.steps.every(s => s.ok), true);
    const again = applyHostedMigrations({
      target: 'rehearsal',
      url,
      confirm: CONFIRMATIONS.rehearsal,
      psql: join(bin, 'psql')
    });
    assert.equal(again.status, 'requires_reset');
    const rolled = applyHostedMigrations({
      target: 'rehearsal',
      url,
      confirm: CONFIRMATIONS.rehearsal,
      rollback: true,
      psql: join(bin, 'psql')
    });
    assert.equal(rolled.status, 'passed');
    assert.deepEqual(rolled.schemas, []);
  } finally {
    try { run('pg_ctl', ['-D', data, '-m', 'immediate', 'stop'], {env}); } catch {}
    rmSync(data, {recursive: true, force: true});
    rmSync(socket, {recursive: true, force: true});
  }
});

test('the rehearsal stand-in never creates platform objects on the canonical path', () => {
  const prelude = execFileSync('sh', ['-c', 'cat ' + join(root, 'db', 'hosted-rehearsal-fixture.sql')], {encoding: 'utf8'});
  assert.match(prelude, /NEVER applied to a hosted project/);
  assert.match(prelude, /CREATE ROLE anon NOLOGIN/);
  assert.match(prelude, /GRANT anon, authenticated, service_role TO CURRENT_USER;/);
  const migration = execFileSync('sh', ['-c', 'cat ' + join(root, 'supabase', 'migrations', '20260106000100_supervised_runtime.sql')], {encoding: 'utf8'});
  assert.doesNotMatch(migration, /CREATE ROLE/);
  assert.doesNotMatch(migration, /CREATE SCHEMA auth/);
});

test('the platform identity check asks the database what it is', () => {
  const identity = execFileSync('sh', ['-c', 'cat ' + join(root, 'db', 'hosted-platform-identity.sql')], {encoding: 'utf8'});
  assert.match(identity, /platform roles missing/);
  assert.match(identity, /auth schema missing/);
  assert.match(identity, /platform identity functions missing/);
  assert.match(identity, /auth\.uid does not read the platform claims/);
});
