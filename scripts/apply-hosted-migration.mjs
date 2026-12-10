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
// The credential never reaches the command line. The connection URL is split
// into PG* environment variables for the child process, so the password is not
// visible in the process table and is never printed.
//
// Every run is confirmed explicitly, and a rehearsal run refuses a Supabase
// host while a canonical run refuses anything that is not a Supabase host.

import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export const CONFIRMATIONS = Object.freeze({
  rehearsal: 'I_CONFIRM_REHEARSAL_MIGRATIONS',
  supabase: 'I_CONFIRM_SUPABASE_MIGRATIONS'
});

// The dedicated Agent project. The canonical target is identified by this
// reference and by nothing else, so a connection string for any other project,
// or for a project that merely looks similar, is refused.
export function canonicalProjectRef() {
  const config = readFileSync(join(root, 'supabase', 'config.toml'), 'utf8');
  const match = /project_id\s*=\s*"([a-z0-9]+)"/.exec(config);
  if (!match) throw Error('CANONICAL_PROJECT_UNKNOWN');
  return match[1];
}

// The trust anchors. Supabase issues the pooler certificate from its own root,
// which is not in the operating system trust store, so that anchor travels with
// the repository. The direct database host and the managed rehearsal database
// are issued by a public authority and are verified against the system store.
export const SUPABASE_ROOT_CA = 'db/ca/supabase-prod-ca-2021.crt';

export function systemTrustAnchor() {
  const candidates = [
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/cert.pem'
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

// Identify the target from the connection string alone. The project reference
// comes from the host in the direct form and from the user name in the pooled
// form, because a pooled connection names the project it belongs to.
export function identifyTarget(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Error('INVALID_CONNECTION_URL');
  }
  const host = (parsed.searchParams.get('host') || parsed.hostname || '').toLowerCase();
  const username = decodeURIComponent(parsed.searchParams.get('user') || parsed.username || '');
  const direct = /^db\.([a-z0-9]{10,40})\.supabase\.(co|com|in)$/.exec(host);
  if (direct) return {kind: 'supabase-direct', host, projectRef: direct[1], pooled: false};
  const pooled = /^[a-z0-9-]+\.pooler\.supabase\.(co|com|in)$/.exec(host);
  if (pooled) {
    const suffix = /\.([a-z0-9]{10,40})$/.exec(username);
    return {kind: 'supabase-pooled', host, projectRef: suffix ? suffix[1] : null, pooled: true};
  }
  return {kind: 'other', host, projectRef: null, pooled: false};
}

export function findPsql() {
  const candidates = [
    '/usr/lib/postgresql/17/bin/psql',
    '/usr/lib/postgresql/16/bin/psql',
    '/usr/lib/postgresql/15/bin/psql',
    '/usr/pgsql-17/bin/psql',
    '/usr/local/pgsql/bin/psql',
    '/usr/bin/psql'
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return 'psql';
}

// Split a connection URL into PG* variables. The password becomes an
// environment variable of the child process and never an argument.
export function hostedConnection(url) {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//.test(url)) throw Error('INVALID_CONNECTION_URL');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Error('INVALID_CONNECTION_URL');
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!parsed.hostname && !parsed.searchParams.get('host')) throw Error('INVALID_CONNECTION_URL');
  if (!database) throw Error('INVALID_CONNECTION_URL');
  // libpq allows the host and the port to be given as parameters, which is how
  // a Unix socket directory is addressed. The same convention is honoured here
  // so a local socket instance and a managed host use one code path.
  const host = parsed.searchParams.get('host') || parsed.hostname;
  const port = parsed.searchParams.get('port') || parsed.port || '5432';
  const env = {
    PGHOST: host,
    PGPORT: port,
    PGUSER: decodeURIComponent(parsed.searchParams.get('user') || parsed.username || ''),
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: '15'
  };
  const password = decodeURIComponent(parsed.password || parsed.searchParams.get('password') || '');
  if (password) env.PGPASSWORD = password;
  return {env, host, port, database};
}

// A label that is safe to print: the host and the database, never the
// credential and never the user.
export function redactEndpoint(url) {
  const {host, port, database} = hostedConnection(url);
  return host + ':' + port + '/' + database;
}

export function isSupabaseHost(host) {
  return /\.supabase\.(co|in|com)$/.test(String(host || '')) || /\.supabase\./.test(String(host || ''));
}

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

// The transport policy. A connection to a managed database is only accepted
// when the server certificate is verified against a named trust anchor, so a
// connection that cannot be verified is refused rather than downgraded. A Unix
// socket has no network path to encrypt, and it is used only against a
// throwaway local instance.
export function transportPolicy({target, identification}) {
  const policy = {sslmode: 'verify-full', sslrootcert: null, encrypted: true};
  if (target === 'supabase') {
    if (identification.kind === 'supabase-pooled') {
      policy.sslrootcert = join(root, SUPABASE_ROOT_CA);
    } else {
      policy.sslrootcert = systemTrustAnchor();
    }
    if (!policy.sslrootcert || !existsSync(policy.sslrootcert)) throw Error('TLS_TRUST_ANCHOR_MISSING');
    return policy;
  }
  if (String(identification.host || '').startsWith('/')) {
    policy.sslmode = 'disable';
    policy.encrypted = false;
    return policy;
  }
  policy.sslrootcert = systemTrustAnchor();
  if (!policy.sslrootcert) throw Error('TLS_TRUST_ANCHOR_MISSING');
  return policy;
}

function psqlFile(psql, file, env) {
  try {
    const stdout = execFileSync(psql, ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], {
      encoding: 'utf8',
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {ok: true, file, stdout};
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
  const {env, host, database} = hostedConnection(url);
  const identification = identifyTarget(url);
  if (target === 'supabase') {
    // The canonical target is identified by the project reference alone.
    if (identification.kind === 'other') throw Error('CANONICAL_TARGET_REQUIRED');
    if (!identification.projectRef) throw Error('CANONICAL_PROJECT_UNIDENTIFIED');
    if (identification.projectRef !== canonicalProjectRef()) throw Error('CANONICAL_PROJECT_REQUIRED');
  }
  if (target === 'rehearsal' && identification.kind !== 'other') {
    throw Error('REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST');
  }
  const transport = transportPolicy({target, identification});
  env.PGSSLMODE = transport.sslmode;
  if (transport.sslrootcert) env.PGSSLROOTCERT = transport.sslrootcert;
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
