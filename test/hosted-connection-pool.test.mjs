// The connection pool, exercised offline.
//
// The pool is written against an injected `connect`, so these tests drive it
// with a fake client and check the rules that matter for correctness without a
// network: a free connection is reused before a new one is opened, the pool
// never exceeds its bound, a waiting caller gets the next released connection
// in order or is told it timed out, a broken connection is discarded and not
// handed on, the pool drains when closed, and an idle connection is evicted.
//
// The live proof against a real database is the pool drill, not this file: a
// test that cannot reach the database cannot claim the database was exercised.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  POOL_ACQUIRE_TIMEOUT,
  POOL_CLOSED,
  POOL_SIZE_INVALID,
  createHostedConnectionPool
} from '../src/hosted-connection-pool.mjs';

function fakeClient(id) {
  return {
    id,
    closed: false,
    broken: false,
    async query() {
      if (this.broken) throw Error('BROKEN');
      return { rows: [{ ok: '1' }] };
    },
    async close() {
      this.closed = true;
    }
  };
}

function fakeConnect() {
  let n = 0;
  const made = [];
  const connect = async () => {
    n += 1;
    const client = fakeClient(n);
    made.push(client);
    return client;
  };
  connect.made = made;
  return connect;
}

test('the pool refuses an invalid size and a missing connect', () => {
  assert.throws(() => createHostedConnectionPool({ size: 0, connect: async () => fakeClient(1) }), new RegExp(POOL_SIZE_INVALID));
  assert.throws(() => createHostedConnectionPool({ size: 2.5, connect: async () => fakeClient(1) }), new RegExp(POOL_SIZE_INVALID));
  assert.throws(() => createHostedConnectionPool({ size: 2 }), /POOL_CONNECT_REQUIRED/);
});

test('a released connection is reused before a new one is opened', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 2, connect });
  const a = await pool.acquire();
  pool.release(a);
  const b = await pool.acquire();
  assert.equal(a, b, 'the same connection was not reused');
  assert.equal(connect.made.length, 1, 'a second connection was opened');
  pool.release(b);
  await pool.close();
});

test('the pool never exceeds its bound and a waiting caller times out', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 2, acquireTimeoutMs: 40, connect });
  const a = await pool.acquire();
  const b = await pool.acquire();
  assert.equal(connect.made.length, 2);
  await assert.rejects(() => pool.acquire(), error => error.code === POOL_ACQUIRE_TIMEOUT);
  assert.equal(connect.made.length, 2, 'the pool opened past its bound');
  assert.equal(pool.stats().totalTimedOut, 1);
  pool.release(a);
  pool.release(b);
  await pool.close();
});

test('a waiting caller receives the next released connection in order', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 1, acquireTimeoutMs: 500, connect });
  const a = await pool.acquire();
  const waiter = pool.acquire();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(pool.stats().waiting, 1);
  pool.release(a);
  const handed = await waiter;
  assert.equal(handed, a, 'the waiter did not receive the released connection');
  pool.release(handed);
  await pool.close();
});

test('a broken connection is discarded and never handed to the next caller', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 1, connect });
  const a = await pool.acquire();
  pool.release(a, { broken: true });
  const b = await pool.acquire();
  assert.notEqual(a, b, 'the broken connection was handed on');
  assert.equal(a.closed, true, 'the broken connection was not closed');
  assert.equal(pool.stats().totalDiscarded, 1);
  pool.release(b);
  await pool.close();
});

test('withConnection releases on success and discards on failure', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 1, connect });
  const value = await pool.withConnection(async client => client.query());
  assert.equal(value.rows[0].ok, '1');
  assert.equal(pool.stats().busy, 0, 'the connection was not released');
  await assert.rejects(() => pool.withConnection(async () => { throw Error('BOOM'); }), /BOOM/);
  assert.equal(pool.stats().totalDiscarded, 1, 'the failed connection was not discarded');
  await pool.close();
});

test('closing the pool drains it, rejects waiters and refuses new acquires', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 1, acquireTimeoutMs: 500, connect });
  const a = await pool.acquire();
  const waiter = pool.acquire();
  await new Promise(resolve => setTimeout(resolve, 5));
  await pool.close();
  await assert.rejects(() => waiter, error => error.code === POOL_CLOSED);
  await assert.rejects(() => pool.acquire(), error => error.code === POOL_CLOSED);
  assert.equal(a.closed, false, 'a busy connection was closed under its caller');
  pool.release(a);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(a.closed, true, 'a connection released after close was not closed');
});

test('an idle connection past the idle timeout is evicted', async () => {
  let now = 1000;
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 2, idleTimeoutMs: 100, clock: () => now, connect });
  const a = await pool.acquire();
  pool.release(a);
  now += 1000;
  const b = await pool.acquire();
  assert.notEqual(a, b, 'the idle connection was not evicted');
  assert.equal(connect.made.length, 2);
  pool.release(b);
  await pool.close();
});

test('the health check reports a live connection and discards a dead one', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 1, connect });
  const a = await pool.acquire();
  pool.release(a);
  const healthy = await pool.healthy();
  assert.equal(healthy.ok, true);
  a.broken = true;
  const dead = await pool.healthy();
  assert.equal(dead.ok, false);
  assert.equal(a.closed, true, 'the dead idle connection was not closed');
  await pool.close();
});

test('the stats reflect what the pool did', async () => {
  const connect = fakeConnect();
  const pool = createHostedConnectionPool({ size: 3, connect });
  const a = await pool.acquire();
  const b = await pool.acquire();
  pool.release(a);
  const stats = pool.stats();
  assert.equal(stats.size, 3);
  assert.equal(stats.opened, 2);
  assert.equal(stats.idle, 1);
  assert.equal(stats.busy, 1);
  assert.equal(stats.totalAcquired, 2);
  pool.release(b);
  await pool.close();
});
