#!/usr/bin/env node
// Verification A — hosted (disposable rehearsal) PostgreSQL.
//
// Read-only. Every statement executed is a SELECT. No migration is applied,
// no schema is changed, no row is written, and no production credential is
// used. The rehearsal target is the only target this script will accept.

import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { resolveHostedEnvironment, identifyTarget, systemTrustAnchor } from '../../src/hosted-connection.mjs';
import { connectPostgres, parsePostgresUrl, redactPostgresUrl } from '../../src/postgres-client.mjs';
import { runHostDbPartitionDrill } from '../../src/host-db-partition-drill.mjs';

// The authentication mechanisms the server offers, observed on the wire.
//
// The client's own view is not enough: the point is to see what the server
// asked for. The startup message is sent and the server's AuthenticationSASL
// message is read back; the password is never sent, so no credential leaves
// this function.
function observeAuthMechanism({url, ca}) {
  const parsed = parsePostgresUrl(url);
  const raw = netConnect({host: parsed.host, port: parsed.port});
  const cString = text => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
  return new Promise((resolve, reject) => {
    let phase = 'raw';
    let secure = null;
    let buffer = Buffer.alloc(0);
    const fail = error => {
      try { raw.destroy(); } catch { /* already gone */ }
      try { if (secure) secure.destroy(); } catch { /* already gone */ }
      reject(error);
    };
    raw.setTimeout(20000, () => fail(Error('CONNECTION_TIMEOUT')));
    raw.once('error', fail);
    raw.once('connect', () => {
      const request = Buffer.alloc(8);
      request.writeInt32BE(8, 0);
      request.writeInt32BE(80877103, 4);
      raw.write(request);
      raw.once('data', answer => {
        if (answer.toString('utf8', 0, 1) !== 'S') return fail(Error('TLS_REFUSED_BY_SERVER'));
        raw.pause();
        const options = {socket: raw, servername: parsed.host, rejectUnauthorized: true};
        if (ca) options.ca = readFileSync(ca, 'utf8');
        secure = tlsConnect(options, () => {
          const version = Buffer.alloc(4);
          version.writeInt32BE(196608, 0);
          const payload = Buffer.concat([
            version,
            cString('user'), cString(parsed.user),
            cString('database'), cString(parsed.database),
            cString('application_name'), cString('eternyx-p6-stage-a-authprobe'),
            Buffer.from([0])
          ]);
          const header = Buffer.alloc(4);
          header.writeInt32BE(payload.length + 4, 0);
          secure.write(Buffer.concat([header, payload]));
          phase = 'secure';
        });
        secure.once('error', fail);
        secure.on('data', chunk => {
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.length >= 5) {
            const type = String.fromCharCode(buffer[0]);
            const length = buffer.readInt32BE(1);
            if (length < 4) return fail(Error('PROTOCOL_VIOLATION'));
            if (buffer.length < length + 1) break;
            const body = buffer.subarray(5, length + 1);
            buffer = buffer.subarray(length + 1);
            if (type !== 'R') continue;
            const code = body.readInt32BE(0);
            if (code === 10) {
              const mechanisms = body.subarray(4).toString('utf8').split('\0').filter(Boolean);
              try { secure.destroy(); raw.destroy(); } catch { /* already gone */ }
              return resolve({mechanisms});
            }
            if (code === 0) continue;
            return fail(Error('AUTHENTICATION_METHOD_UNSUPPORTED'));
          }
        });
      });
    });
    if (phase === 'raw') raw.resume();
  });
}

// Only the rehearsal key is read from .env, and only for this local harness.
// No canonical credential is read, printed or passed anywhere.
function rehearsalUrlFromEnvFile() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const text = readFileSync(new URL('../../.env', import.meta.url), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      const value = match[1].trim().replace(/^["']|["']$/g, '');
      if (value) return value;
    }
  } catch { /* no env file */ }
  return null;
}

const OUT = new URL('./evidence/', import.meta.url);
const url = rehearsalUrlFromEnvFile();

const out = {
  schema: 'eternyx-p6-stage-a-verification-a-v1',
  at: new Date().toISOString(),
  target: 'rehearsal',
  checks: {},
  observations: {},
  commands: []
};

function record(name, value) {
  out.checks[name] = value;
  return value;
}

if (typeof url !== 'string' || !/^postgres(ql)?:\/\//.test(url)) {
  out.status = 'blocked';
  out.reason = 'NO_REHEARSAL_CONNECTION';
  writeFileSync(new URL('verification-a.json', OUT), JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

// The target must not be a canonical Supabase host. The policy module refuses
// that pairing outright, but the check is made explicit here so the evidence
// says so on its own.
const identification = identifyTarget(url);
out.observations.endpoint = redactPostgresUrl(url);
out.observations.identification = identification;
out.observations.trustAnchor = systemTrustAnchor();

if (identification.kind !== 'other') {
  out.status = 'blocked';
  out.reason = 'REHEARSAL_TARGET_IS_A_CANONICAL_HOST';
  writeFileSync(new URL('verification-a.json', OUT), JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const {env, host, database, transport} = resolveHostedEnvironment({target: 'rehearsal', url});
out.observations.transport = {sslmode: transport.sslmode, verified: transport.encrypted, sslrootcert: transport.sslrootcert};
out.observations.database = database;

const real = parsePostgresUrl(url);
const ca = transport.sslrootcert;

// ---------------------------------------------------------------- connection
let client = null;
try {
  client = await connectPostgres({url, ca, applicationName: 'eternyx-p6-stage-a', timeoutMs: 20000});
  record('connected', true);

  const hello = await client.query('SELECT 1 AS ok');
  record('readOnlyQuerySucceeded', Number(hello.rows[0].ok) === 1);
} catch (error) {
  out.observations.connectError = error && (error.code || error.message);
  record('connected', false);
} finally {
  try { if (client) await client.close(); } catch { /* already closed */ }
}

// The transport is encrypted and the server agrees. pg_stat_ssl reports the
// negotiated version and cipher for this very backend.
try {
  const sslClient = await connectPostgres({url, ca, applicationName: 'eternyx-p6-stage-a-tls', timeoutMs: 20000});
  const ssl = await sslClient.query(
    'SELECT ssl, version, cipher, bits FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
  );
  const sslRow = ssl.rows[0] || {};
  out.observations.tls = {
    // What the client negotiated on the wire.
    negotiatedProtocol: sslClient.socket.getProtocol ? sslClient.socket.getProtocol() : null,
    socketEncrypted: sslClient.socket.encrypted === true,
    authorized: sslClient.socket.authorized === true,
    // What the backend reports. A managed proxy that terminates TLS in front
    // of the database makes this false for the pooled backend connection
    // while the client's own transport is still verified TLS; it is recorded
    // as observed, not as the verdict.
    backendSsl: sslRow.ssl === true || sslRow.ssl === 't',
    backendVersion: sslRow.version || null,
    backendCipher: sslRow.cipher || null
  };
  await sslClient.close();
} catch (error) {
  out.observations.tlsError = error && (error.code || error.message);
}
record('tlsVerified', Boolean(out.observations.tls && out.observations.tls.socketEncrypted && out.observations.tls.authorized && out.observations.tls.negotiatedProtocol));

// The client's own view of the socket: the peer certificate was verified
// against the named trust anchor, with no downgrade.
try {
  const certClient = await connectPostgres({url, ca, applicationName: 'eternyx-p6-stage-a-cert', timeoutMs: 20000});
  const cert = certClient.socket.getPeerCertificate ? certClient.socket.getPeerCertificate() : {};
  out.observations.peerCertificate = {
    subject: cert.subject ? cert.subject.CN : null,
    issuer: cert.issuer ? cert.issuer.CN : null,
    validTo: cert.valid_to || null,
    authorized: certClient.socket.authorized === true,
    authorizationError: certClient.socket.authorizationError || null,
    verificationError: certClient.socket.authorizationError || null
  };
  await certClient.close();
} catch (error) {
  out.observations.peerCertificateError = error && (error.code || error.message);
}
record('peerCertificateAuthorized', Boolean(out.observations.peerCertificate && out.observations.peerCertificate.authorized));

// SCRAM-SHA-256, observed on the wire rather than inferred: the server's
// AuthenticationSASL message names the mechanisms it will accept.
try {
  out.observations.authMechanism = await observeAuthMechanism({url, ca});
} catch (error) {
  out.observations.authMechanismError = error && (error.code || error.message);
}
record('scramSha256Negotiated', Boolean(out.observations.authMechanism && out.observations.authMechanism.mechanisms.includes('SCRAM-SHA-256')));

// The server's own view of the rules that govern this user, when the
// privilege allows this role to read them.
try {
  const hbaClient = await connectPostgres({url, ca, applicationName: 'eternyx-p6-stage-a-hba', timeoutMs: 20000});
  const hba = await hbaClient.query(
    'SELECT type, auth_method, user_name, address FROM pg_hba_file_rules ORDER BY line_number'
  );
  out.observations.hbaRules = hba.rows.map(r => ({type: r.type, auth_method: r.auth_method, user_name: r.user_name, address: r.address}));
  await hbaClient.close();
} catch (error) {
  out.observations.hbaRulesError = error && (error.code || error.message);
}

// A read-only catalogue probe: the server identifies itself.
try {
  const catClient = await connectPostgres({url, ca, applicationName: 'eternyx-p6-stage-a-cat', timeoutMs: 20000});
  const version = await catClient.query('SELECT version() AS v, current_database() AS db, current_user AS u');
  out.observations.server = {
    version: String(version.rows[0].v || '').split(',')[0],
    database: version.rows[0].db,
    user: version.rows[0].u ? '<set>' : '<none>'
  };
  await catClient.close();
} catch (error) {
  out.observations.serverError = error && (error.code || error.message);
}
record('serverIdentified', Boolean(out.observations.server && out.observations.server.version));

// ------------------------------------------------------- named failure codes
const failures = {};

// Wrong password: the same user, the wrong secret.
try {
  const parsed = new URL(url);
  const wrong = new URL(url);
  wrong.password = 'definitely-not-the-password-' + createHash('sha256').update(String(parsed.password)).digest('hex').slice(0, 12);
  const bad = await connectPostgres({url: wrong.toString(), ca, applicationName: 'eternyx-p6-stage-a-badpw', timeoutMs: 20000});
  await bad.close();
  failures.badPassword = {code: null, error: 'CONNECTED_WITH_WRONG_PASSWORD'};
} catch (error) {
  failures.badPassword = {code: error && error.code ? error.code : null, error: error && error.message};
}

// Wrong port: nothing is listening there.
try {
  const wrongPort = new URL(url);
  wrongPort.port = '5433';
  const bad = await connectPostgres({url: wrongPort.toString(), ca, applicationName: 'eternyx-p6-stage-a-badport', timeoutMs: 8000});
  await bad.close();
  failures.wrongPort = {code: null, error: 'CONNECTED_ON_WRONG_PORT'};
} catch (error) {
  failures.wrongPort = {code: error && error.code ? error.code : null, error: error && error.message};
}

// Unreachable host: a name that cannot resolve.
try {
  const badHost = new URL(url);
  badHost.hostname = 'no-such-host.invalid';
  const bad = await connectPostgres({url: badHost.toString(), ca, applicationName: 'eternyx-p6-stage-a-badhost', timeoutMs: 8000});
  await bad.close();
  failures.unreachableHost = {code: null, error: 'CONNECTED_TO_UNREACHABLE_HOST'};
} catch (error) {
  failures.unreachableHost = {code: error && error.code ? error.code : null, error: error && error.message};
}

// A blackholed address: the connection is attempted and never answered.
try {
  const blackhole = new URL(url);
  blackhole.hostname = '10.255.255.1';
  blackhole.port = '5432';
  const bad = await connectPostgres({url: blackhole.toString(), ca, applicationName: 'eternyx-p6-stage-a-timeout', timeoutMs: 3000});
  await bad.close();
  failures.connectTimeout = {code: null, error: 'CONNECTED_TO_BLACKHOLE'};
} catch (error) {
  failures.connectTimeout = {code: error && error.code ? error.code : null, error: error && error.message};
}

// Hostname validation: connect to the real host but verify the certificate
// against a name the server does not hold. The connection must fail.
try {
  const wrongName = await connectPostgres({
    url,
    ca,
    applicationName: 'eternyx-p6-stage-a-badtls',
    timeoutMs: 20000,
    tlsServername: 'wrong-name.invalid'
  });
  await wrongName.close();
  failures.hostnameValidation = {code: null, error: 'ACCEPTED_WRONG_HOSTNAME'};
} catch (error) {
  failures.hostnameValidation = {code: error && error.code ? error.code : null, error: error && error.message};
}

out.observations.namedFailures = failures;
record('badPasswordRejected', Boolean(failures.badPassword.code));
record('wrongPortRejected', failures.wrongPort.error !== 'CONNECTED_ON_WRONG_PORT');
record('unreachableHostRejected', failures.unreachableHost.error !== 'CONNECTED_TO_UNREACHABLE_HOST');
record('connectTimeoutNamed', failures.connectTimeout.error === 'CONNECTION_TIMEOUT');
record('hostnameValidationEnforced', failures.hostnameValidation.error !== 'ACCEPTED_WRONG_HOSTNAME');

// ------------------------------------------------------- outage and recovery
// The existing drill: a transparent TCP proxy in front of the real database,
// severed and restored, with read-only queries only.
const drill = await runHostDbPartitionDrill({databaseUrl: url, target: 'rehearsal'});
out.observations.partitionDrill = drill;
record('outageAndRecoveryProven', drill.status === 'passed');

writeFileSync(new URL('verification-a.json', OUT), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
