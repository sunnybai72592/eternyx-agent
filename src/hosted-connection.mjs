// The hosted connection policy.
//
// Everything that touches a managed database goes through this module, so the
// rules about which database is being addressed and how the transport is
// protected live in one place instead of in each caller.
//
// The rules are:
//
//   * The credential never reaches a command argument. A connection URL is
//     split into PG* environment variables for the child process.
//
//   * The canonical project is identified by its project reference and by
//     nothing else. The reference comes from the host in the direct form and
//     from the user name in the pooled form, so a connection string for any
//     other project is refused.
//
//   * A managed connection is only accepted when the server certificate is
//     verified against a named trust anchor. A connection that cannot be
//     verified is refused, never downgraded. The Supabase pooler certificate
//     is issued by the Supabase root, which is not in the operating system
//     trust store, so that anchor travels with the repository. The direct
//     database host and the managed rehearsal database are issued by a public
//     authority and are verified against the system store.
//
//   * A Unix socket has no network path to encrypt. It is used only against a
//     throwaway local instance, and it is the only case where the transport
//     is not encrypted.

import {existsSync, readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));

export const SUPABASE_ROOT_CA = 'db/ca/supabase-prod-ca-2021.crt';

export function canonicalProjectRef() {
  const config = readFileSync(join(root, 'supabase', 'config.toml'), 'utf8');
  const match = /project_id\s*=\s*"([a-z0-9]+)"/.exec(config);
  if (!match) throw Error('CANONICAL_PROJECT_UNKNOWN');
  return match[1];
}

export function systemTrustAnchor() {
  const candidates = [
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/cert.pem'
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

// Identify the target from the connection string alone.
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

// The transport policy for a target.
export function transportPolicy({target, identification}) {
  const policy = {sslmode: 'verify-full', sslrootcert: null, encrypted: true};
  if (target === 'supabase') {
    policy.sslrootcert = identification.kind === 'supabase-pooled'
      ? join(root, SUPABASE_ROOT_CA)
      : systemTrustAnchor();
    if (!policy.sslrootcert || !existsSync(policy.sslrootcert)) throw Error('TLS_TRUST_ANCHOR_MISSING');
    return policy;
  }
  if (String(identification.host || '').startsWith('/')) {
    policy.sslmode = 'disable';
    policy.encrypted = false;
    return policy;
  }
  // A rehearsal database that presents its own certificate is verified
  // against that certificate when the operator names it, and against the
  // system store otherwise. The mode is still `verify-full` in both cases:
  // naming an anchor narrows the trust, it never disables the check.
  const named = process.env.PGSSLROOTCERT;
  if (typeof named === 'string' && named.length > 0 && existsSync(named)) {
    policy.sslrootcert = named;
    return policy;
  }
  policy.sslrootcert = systemTrustAnchor();
  if (!policy.sslrootcert) throw Error('TLS_TRUST_ANCHOR_MISSING');
  return policy;
}

// Resolve a connection into an environment that is safe to hand to a child
// process: the credential stays in the environment, the transport is verified,
// and the target is identified.
export function resolveHostedEnvironment({target, url}) {
  const identification = identifyTarget(url);
  if (target === 'supabase') {
    if (identification.kind === 'other') throw Error('CANONICAL_TARGET_REQUIRED');
    if (!identification.projectRef) throw Error('CANONICAL_PROJECT_UNIDENTIFIED');
    if (identification.projectRef !== canonicalProjectRef()) throw Error('CANONICAL_PROJECT_REQUIRED');
  }
  if (target === 'rehearsal' && identification.kind !== 'other') {
    throw Error('REHEARSAL_STANDIN_REFUSED_ON_CANONICAL_HOST');
  }
  const {env, host, database} = hostedConnection(url);
  const transport = transportPolicy({target, identification});
  env.PGSSLMODE = transport.sslmode;
  if (transport.sslrootcert) env.PGSSLROOTCERT = transport.sslrootcert;
  return {env, host, database, identification, transport};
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
