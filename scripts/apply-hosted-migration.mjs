#!/usr/bin/env node
// Apply the reviewed hosted migrations to a real Postgres and prove them there.
//
// Two targets are supported and they are deliberately not interchangeable:
//
//   rehearsal  a managed Postgres that is NOT the canonical store. The
//              platform shape (the anon, authenticated and service_role roles
//              and the auth schema) is supplied by the disposable stand-in in
//              db/hosted-rehearsal-fixture.sql, exactly as the local rehearsal
//              does. The stand-in is never applied to the canonical project.
//
//   supabase   the canonical hosted project. The platform supplies the roles
//              and the auth schema, so no stand-in is applied and no platform
//              object is ever created or replaced.
//
// The target is identified by the project reference alone, and the transport
// is verified against a named trust anchor. Both rules live in
// src/hosted-connection.mjs, and the credential never reaches a command line:
// the connection URL is split into PG* environment variables for the child
// process, so the password is not visible in the process table and is never
// printed.
//
// Every run is confirmed explicitly, and a rehearsal run refuses a Supabase
// host while a canonical run refuses anything that is not the dedicated
// project.

import {execFileSync} from 'node:child_process';
import {readdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  canonicalProjectRef,
  findPsql,
  identifyTarget,
  redactEndpoint,
  resolveHostedEnvironment
} from '../src/hosted-connection.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export const CONFIRMATIONS = Object.freeze({
  rehearsal: 'I_CONFIRM_REHEARSAL_MIGRATIONS',
  supabase: 'I_CONFIRM_SUPABASE_MIGRATIONS'
});

export const HOSTED_VERIFICATION = Object.freeze([
  'db/hosted-preflight.sql',
  'db/supervised-acceptance.sql',
  'db/hosted-lease-acceptance.sql',
  'db/hosted-tenant-acceptance.sql'
]);

// The canonical project must still be the platform it claims to be. This is
// checked against the connected database, not against the connection string,
// so a look-alike host cannot pass by looking right.
export const PLATFORM_IDENTITY = Object.freeze([
  'db/hosted-platform-identity.sql'
]);

export function migrationPlan(target) {
  if (target === 'supabase') {
    return {
      target,
      // The platform is identified before anything is created, so a look-alike
      // host is refused before it owns an object.
      precheck: [...PLATFORM_IDENTITY],
      prelude: [],
      migrations: readdirSync(join(root, 'supabase', 'migrations')).filter(f => f.endsWith('.sql')).sort(),
      verify: [...HOSTED_VERIFICATION],
      rollback: readdirSync(join(root, 'supabase', 'rollback')).filter(f => f.endsWith('.sql')).sort().reverse()
    };
  }
  if (target === 'rehearsal') {
    return {
      target,
      precheck: [],
      prelude: ['db/hosted-rehearsal-fixture.sql'],
      migrations: readdirSync(join(root, 'supabase', 'migrations')).filter(f => f.endsWith('.sql')).sort(),
      verify: [...HOSTED_VERIFICATION],
      rollback: readdirSync(join(root, 'supabase', 'rollback')).filter(f => f.endsWith('.sql')).sort().reverse()
    };
  }
  throw Error('UNKNOWN_TARGET');
}

function psqlFile(psql, file, env) {
  try {
    execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {ok: true, file};
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message || '');
    return {ok: false, file, detail: detail.trim().split('\n').slice(-8).join('\n')};
  }
}

function psqlQuery(psql, sql, env) {
  try {
    return execFileSync(psql, ['-X', '-A', '-t', '-c', sql], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

export function appliedSchemas(psql, env) {
  const out = psqlQuery(psql,
    "SELECT coalesce(string_agg(nspname, ',' ORDER BY nspname), '') FROM pg_namespace WHERE nspname IN " +
    "('eternyx_agent_supervised','eternyx_agent_account','eternyx_agent_lease','eternyx_agent_tenant')",
    env);
  return out ? out.split(',').filter(Boolean) : [];
}

export function applyHostedMigrations({target, url, confirm, rollback = false, reset = false, dryRun = false, psql = findPsql()} = {}) {
  const plan = migrationPlan(target);
  const expected = CONFIRMATIONS[target];
  if (confirm !== expected) throw Error('MIGRATION_CONFIRMATION_REQUIRED');
  const {env, database, identification, transport} = resolveHostedEnvironment({target, url});
  const steps = [];
  const rollbackFiles = plan.rollback.map(f => join(root, 'supabase', 'rollback', f));
  const files = rollback ? rollbackFiles : [
    ...(reset ? rollbackFiles : []),
    ...plan.precheck.map(f => join(root, f)),
    ...plan.prelude.map(f => join(root, f)),
    ...plan.migrations.map(f => join(root, 'supabase', 'migrations', f)),
    ...plan.verify.map(f => join(root, f))
  ];
  if (dryRun) {
    return {
      status: 'planned',
      target,
      endpoint: redactEndpoint(url),
      database,
      identification,
      transport: {sslmode: transport.sslmode, verified: transport.encrypted},
      steps: files.map(f => f.slice(root.length)),
      rollback,
      reset
    };
  }
  const existing = appliedSchemas(psql, env);
  if (!rollback && !reset && existing.length) {
    return {
      status: 'requires_reset',
      target,
      endpoint: redactEndpoint(url),
      database,
      existing,
      steps: [],
      reason: 'The Agent schemas are already present. Re-run with --reset to roll them back before applying.'
    };
  }
  for (const file of files) {
    const result = psqlFile(psql, file, env);
    steps.push({file: file.slice(root.length), ok: result.ok, detail: result.ok ? undefined : result.detail});
    if (!result.ok) {
      return {status: 'failed', target, endpoint: redactEndpoint(url), database, steps, failedAt: file.slice(root.length)};
    }
  }
  return {
    status: 'passed',
    target,
    endpoint: redactEndpoint(url),
    database,
    identification,
    transport: {sslmode: transport.sslmode, verified: transport.encrypted},
    migrations: plan.migrations.length,
    schemas: appliedSchemas(psql, env),
    steps,
    rollback,
    reset
  };
}

function readTarget(argv) {
  const arg = argv.find(a => a.startsWith('--target='));
  return arg ? arg.slice('--target='.length) : 'rehearsal';
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const target = readTarget(process.argv);
  const rollback = process.argv.includes('--rollback');
  const reset = process.argv.includes('--reset');
  const dryRun = process.argv.includes('--dry-run');
  const url = target === 'supabase'
    ? (process.env.SUPABASE_DATABASE_URL_POOLED || process.env.SUPABASE_DATABASE_URL)
    : process.env.DATABASE_URL;
  if (!url) {
    console.error('No connection URL for target "' + target + '". Set ' +
      (target === 'supabase' ? 'SUPABASE_DATABASE_URL' : 'DATABASE_URL') + ' in the operator environment.');
    process.exitCode = 2;
  } else {
    try {
      const report = applyHostedMigrations({
        target,
        url,
        confirm: process.env.ETERNYX_HOSTED_MIGRATION_CONFIRM,
        rollback,
        reset,
        dryRun
      });
      if (report.status === 'failed') {
        console.error('Hosted migration failed at ' + report.failedAt + ' on ' + report.endpoint);
        for (const step of report.steps.filter(s => !s.ok)) console.error(step.detail);
        process.exitCode = 1;
      } else if (report.status === 'requires_reset') {
        console.error('Hosted migration not applied: ' + report.existing.join(', ') + ' already present on ' + report.endpoint + '. ' + report.reason);
        process.exitCode = 1;
      } else if (report.status === 'planned') {
        console.log('Hosted migration plan for ' + report.target + ' at ' + report.endpoint + ':');
        for (const step of report.steps) console.log('  ' + step);
      } else {
        console.log('Hosted migration ' + report.status + ' on ' + report.endpoint + ': ' +
          (report.rollback ? report.steps.length + ' rollback files applied' : report.migrations + ' migrations applied and verified'));
      }
    } catch (error) {
      console.error(String(error.message || error));
      process.exitCode = 1;
    }
  }
}
