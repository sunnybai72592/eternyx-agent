// The connection pool, exercised against a real hosted PostgreSQL.
//
// The offline tests prove the pool's bookkeeping with a fake client. This drill
// proves the same rules against a real database, where a connection is a TLS
// handshake and a SCRAM exchange and a query is a round trip:
//
//   * concurrency: the pool hands out distinct connections to concurrent
//     callers, and each caller's query returns its own value, so two callers
//     never share a connection and never see each other's result;
//   * reuse: after release, the next caller gets a connection back and its
//     query succeeds, and the pool did not open a fresh connection for it;
//   * the bound: with every connection busy, one more acquire waits and is
//     told it timed out rather than opening past the bound;
//   * health: the health check round-trips against a live connection;
//   * eviction: a connection idle past the idle timeout is closed and a later
//     acquire opens a new one;
//   * drain: after close, acquire is refused and the pool's connections are
//     closed.
//
// What this does not close: the pool bounds one process and not the fleet, and
// two processes each holding `size` connections still open `2 * size`; it does
// not speak the managed pooler's own protocol, so a pooler in front of the
// database is not exercised; and it does not retry a caller's query, because a
// retry is the caller's decision.

import { resolveHostedEnvironment } from './hosted-connection.mjs';
import { connectPostgres, redactPostgresUrl } from './postgres-client.mjs';
import { createHostedConnectionPool, POOL_ACQUIRE_TIMEOUT, POOL_CLOSED } from './hosted-connection-pool.mjs';

export const POOL_DRILL_SCHEMA = 'eternyx-hosted-pool-v1';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(error) {
  return error instanceof Error ? error.message : String(error);
}

export async function runHostedPoolDrill({ databaseUrl, target = 'rehearsal' } = {}) {
  const { identification, transport } = resolveHostedEnvironment({ target, url: databaseUrl });
  const endpoint = redactPostgresUrl(databaseUrl);

  const report = {
    schema: POOL_DRILL_SCHEMA,
    status: 'failed',
    target,
    endpoint,
    projectRef: identification.projectRef,
    transport: { sslmode: transport.sslmode, verified: transport.encrypted },
    size: 3,
    checks: {
      concurrentCallersIsolated: false,
      connectionReused: false,
      boundRespected: false,
      healthChecked: false,
      idleEvicted: false,
      drained: false
    },
    observed: { connectionsOpened: 0, queriesRun: 0 },
    hostedVerified: false,
    externalActions: false,
    reasons: [],
    whatThisDoesNotClose:
      'What this does not close: the pool bounds one process and not the fleet, and two processes each ' +
      'holding `size` connections still open `2 * size`; it does not speak the managed pooler\'s own ' +
      'protocol, so a pooler in front of the database is not exercised; and it does not retry a caller\'s ' +
      'query, because a retry is the caller\'s decision.'
  };

  const size = report.size;
  let opened = 0;
  let totalConnects = 0;
  const connect = async options => {
    const client = await connectPostgres(options);
    opened += 1;
    totalConnects += 1;
    return client;
  };

  const pool = createHostedConnectionPool({
    url: databaseUrl,
    ca: transport.sslrootcert,
    size,
    applicationName: 'eternyx-agent-pool-drill',
    idleTimeoutMs: 80,
    acquireTimeoutMs: 60,
    connect
  });

  try {
    // 1. Concurrency: distinct connections, distinct values.
    const held = await Promise.all(Array.from({ length: size }, () => pool.acquire()));
    const results = await Promise.all(held.map((client, index) => client.query('SELECT $1::int AS v', [index + 1])));
    report.observed.queriesRun += results.length;
    report.checks.concurrentCallersIsolated = results.every((result, index) => Number(result.rows[0].v) === index + 1)
      && new Set(held).size === size;

    // 2. Reuse: release them all, then take one back and use it. The pool had
    //    opened exactly `size` connections, so a successful query after the
    //    bound was reached means a connection was reused and not reopened.
    const openedBeforeReuse = opened;
    for (const client of held) pool.release(client);
    const reused = await pool.acquire();
    const reusedResult = await reused.query('SELECT $1::int AS v', [42]);
    report.observed.queriesRun += 1;
    report.checks.connectionReused = Number(reusedResult.rows[0].v) === 42 && opened === openedBeforeReuse;
    pool.release(reused);

    // 3. The bound: hold every connection, then one more acquire must wait and
    //    time out rather than open past the bound.
    const heldAgain = await Promise.all(Array.from({ length: size }, () => pool.acquire()));
    let timedOut = false;
    try {
      await pool.acquire();
    } catch (error) {
      timedOut = error && error.code === POOL_ACQUIRE_TIMEOUT;
    }
    report.checks.boundRespected = timedOut && pool.stats().opened === size;
    for (const client of heldAgain) pool.release(client);

    // 4. Health: the check round-trips against a live connection.
    const health = await pool.healthy();
    report.checks.healthChecked = health.ok === true;

    // 5. Eviction: let the idle connections sit past the idle timeout, then
    //    take one back. A new connection is opened because the old ones were
    //    evicted.
    await sleep(140);
    const connectsBeforeEvict = totalConnects;
    const afterEvict = await pool.acquire();
    const afterEvictResult = await afterEvict.query('SELECT 1 AS v');
    report.observed.queriesRun += 1;
    report.checks.idleEvicted = Number(afterEvictResult.rows[0].v) === 1 && totalConnects > connectsBeforeEvict;
    pool.release(afterEvict);

    // 6. Drain: close, and acquire is refused.
    await pool.close();
    let refused = false;
    try {
      await pool.acquire();
    } catch (error) {
      refused = error && error.code === POOL_CLOSED;
    }
    report.checks.drained = refused;

    report.observed.connectionsOpened = opened;
    report.externalActions = true;

    const passed = Object.values(report.checks).every(Boolean);
    if (!passed) {
      report.reasons.push('POOL_NOT_PROVEN');
      return report;
    }
    report.status = 'passed';
    report.hostedVerified = true;
    return report;
  } catch (error) {
    report.reasons.push(failure(error));
    return report;
  } finally {
    try { await pool.close(); } catch { /* nothing left to close */ }
  }
}
