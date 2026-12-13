// A partition between a host and the database, survived.
//
// Every hosted drill so far reached the database directly. A real deployment
// puts a network between the host and the database, and that network can fail:
// a route disappears, a security group changes, a proxy restarts. The release
// gate named this as a gap and could not close it, because nothing in the gate
// ever put a link between the host and the database that it could cut.
//
// This drill does. It stands a transparent TCP proxy in front of the real
// database, reaches the database through it with the real host's certificate
// verified, proves a query works, severs the proxy so every live socket dies
// and every new connection is refused, and proves the host sees a real
// connection failure and not an injected flag. It then restores the proxy and
// proves the host recovers: a fresh connection works and the pool discards the
// broken connection it was holding and opens a new one.
//
// The proxy forwards bytes and does not terminate TLS, so the connection is the
// same verified transport a direct connection is; only the path to it is cut.
//
// What this does not close: the proxy is loopback and the cut is a destroyed
// socket, so this is a clean cut and not packet loss, a half-open link or a
// route that blackholes traffic; the database is the real hosted database and
// the network is not the real network between the deployment and the database;
// the drill proves one host recovers and not that a fleet does; and the release
// gate still reports `productionReady: false` for the one condition it cannot
// exercise (point-in-time recovery).

import { resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, parsePostgresUrl, redactPostgresUrl } from './postgres-client.mjs';
import { createPartitionProxy } from './partition-proxy.mjs';
import { createHostedConnectionPool, POOL_ACQUIRE_TIMEOUT } from './hosted-connection-pool.mjs';

export const HOST_DB_PARTITION_SCHEMA = 'eternyx-host-db-partition-v1';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

// Rebuild a connection URL that points at the proxy's address but carries the
// real credentials and database, so the only difference from a direct
// connection is the path.
export function proxiedUrl(url, proxyHost, proxyPort) {
  const parsed = new URL(url);
  const database = decodeURIComponent(parsed.searchParams.get('dbname') || parsed.pathname.replace(/^\//, ''));
  const user = decodeURIComponent(parsed.searchParams.get('user') || parsed.username || '');
  const password = decodeURIComponent(parsed.searchParams.get('password') || parsed.password || '');
  return 'postgresql://' + encodeURIComponent(user) + ':' + encodeURIComponent(password) +
    '@' + proxyHost + ':' + proxyPort + '/' + encodeURIComponent(database);
}

export async function runHostDbPartitionDrill({ databaseUrl, target = 'rehearsal' } = {}) {
  const { identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  const endpoint = redactPostgresUrl(databaseUrl);
  const real = parsePostgresUrl(databaseUrl);

  const report = {
    schema: HOST_DB_PARTITION_SCHEMA,
    status: 'failed',
    target,
    endpoint,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    checks: {
      initialQuerySucceeded: false,
      queryFailedWhenCut: false,
      newConnectionRefusedWhenCut: false,
      recoveredAfterRestore: false,
      poolDiscardedBrokenConnection: false
    },
    observed: { realHost: real.host, cutError: null, restoredQueries: 0 },
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: the proxy is loopback and the cut is a destroyed socket, so this is a ' +
      'clean cut and not packet loss, a half-open link or a route that blackholes traffic; the network is ' +
      'not the real network between the deployment and the database; the drill proves one host recovers and ' +
      'not that a fleet does; and the release gate still reports `productionReady: false` for the one ' +
      'condition it cannot exercise (point-in-time recovery).'
  };

  const proxy = createPartitionProxy({ targetHost: real.host, targetPort: real.port });
  let direct = null;
  let pool = null;
  try {
    const proxyPort = await proxy.listen();
    const viaProxy = proxiedUrl(databaseUrl, '127.0.0.1', proxyPort);
    const connectThroughProxy = options => connectPostgres({ ...options, tlsServername: real.host });

    // 1. The database is reachable through the proxy, with the real host's
    //    certificate verified.
    direct = await connectThroughProxy({ url: viaProxy, ca: transport.sslrootcert, applicationName: 'eternyx-agent-partition-before' });
    const before = await direct.query('SELECT 1 AS ok');
    report.checks.initialQuerySucceeded = Number(before.rows[0].ok) === 1;

    // 2. Cut the link. The live connection dies, and its next query fails with
    //    a real connection error.
    proxy.sever();
    let cutFailed = false;
    try {
      await direct.query('SELECT 1 AS ok');
    } catch (error) {
      cutFailed = true;
      report.observed.cutError = (error && error.code) || failure(error);
    }
    report.checks.queryFailedWhenCut = cutFailed;

    // 3. A new connection through the cut link is refused.
    let refused = false;
    try {
      const doomed = await connectThroughProxy({ url: viaProxy, ca: transport.sslrootcert, applicationName: 'eternyx-agent-partition-cut' });
      await doomed.close();
    } catch {
      refused = true;
    }
    report.checks.newConnectionRefusedWhenCut = refused;

    // 4. Restore the link. A fresh connection works, so the host recovers.
    proxy.restore();
    const after = await connectThroughProxy({ url: viaProxy, ca: transport.sslrootcert, applicationName: 'eternyx-agent-partition-after' });
    const restored = await after.query('SELECT 1 AS ok');
    report.observed.restoredQueries += 1;
    report.checks.recoveredAfterRestore = Number(restored.rows[0].ok) === 1;
    await after.close();

    // 5. The pool discards the broken connection it was holding and opens a
    //    new one after the link returns.
    pool = createHostedConnectionPool({
      url: viaProxy,
      ca: transport.sslrootcert,
      size: 1,
      acquireTimeoutMs: 4000,
      connect: options => connectPostgres({ ...options, tlsServername: real.host })
    });
    const pooled = await pool.acquire();
    await pooled.query('SELECT 1 AS ok');
    proxy.sever();
    // A query on the broken pooled connection fails; the pool discards it.
    let pooledFailed = false;
    try {
      await pooled.query('SELECT 1 AS ok');
    } catch {
      pooledFailed = true;
    }
    pool.release(pooled, { broken: true });
    proxy.restore();
    // After restore a fresh acquire succeeds through a new connection.
    let recoveredThroughPool = false;
    try {
      const fresh = await pool.acquire();
      const result = await fresh.query('SELECT 1 AS ok');
      report.observed.restoredQueries += 1;
      recoveredThroughPool = Number(result.rows[0].ok) === 1;
      pool.release(fresh);
    } catch (error) {
      if (error && error.code === POOL_ACQUIRE_TIMEOUT) recoveredThroughPool = false;
    }
    report.checks.poolDiscardedBrokenConnection = pooledFailed && recoveredThroughPool;

    report.externalActions = true;

    const passed = Object.values(report.checks).every(Boolean);
    if (!passed) {
      report.reasons.push('HOST_DB_PARTITION_NOT_PROVEN');
      return report;
    }
    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(failure(error));
    return report;
  } finally {
    try { if (direct) await direct.close(); } catch { /* already broken */ }
    try { if (pool) await pool.close(); } catch { /* already drained */ }
    try { await proxy.close(); } catch { /* already closed */ }
  }
}
