// An application-layer connection pool for the hosted PostgreSQL.
//
// Every hosted path until now opened its own connection and closed it when it
// was done: the drills, the acceptances and the CLIs. That is right for a
// one-shot drill and wrong for a server. A server that opens a fresh TLS
// handshake and SCRAM exchange per request pays for it on every request, and a
// burst of requests opens a burst of connections that the database has to
// admit all at once. The release gate named this as a gap and could not close
// it, because there was no long-lived path to pool.
//
// This module is the pool. It is bounded, so the number of connections a
// process holds is a constant it declares and not a function of load. It
// reuses a free connection before it opens one, waits in a first-in-first-out
// queue when every connection is busy, and refuses rather than opening past its
// bound. It discards a connection that failed instead of returning a broken one
// to the next caller. It evicts a connection that sat idle too long, so a
// quiet process does not hold a connection the database could reclaim. It
// drains: once it is closed, no new acquire succeeds and the idle connections
// are closed.
//
// The pool is written against an injected `connect`, so it is exercised
// offline with a fake client and against a real database with the same code.
// The rules it keeps are the rules that matter for correctness:
//
//   * a checkout hands out one connection to one caller, and two callers never
//     hold the same connection at the same time;
//   * a connection that threw is never handed to the next caller;
//   * the pool never exceeds its bound, even under a burst;
//   * a caller that waits past the acquire timeout is told so, with a reason
//     code, and not left hanging;
//   * closing the pool closes what it opened.
//
// What this does not close: the pool is in-process, so it bounds one process
// and not the fleet, and two processes each holding `size` connections still
// open `2 * size`; it does not speak the database's own pooler protocol, so a
// managed pooler in front of the database is not exercised; it does not
// validate a connection with a round trip before handing it out beyond the
// optional health check a caller asks for, so a connection that died silently
// while idle is found on first use and not at checkout; and it does not retry
// a query a caller sent, because a retry is the caller's decision and not the
// pool's.

export const POOL_ACQUIRE_TIMEOUT = 'POOL_ACQUIRE_TIMEOUT';
export const POOL_CLOSED = 'POOL_CLOSED';
export const POOL_SIZE_INVALID = 'POOL_SIZE_INVALID';

export function createHostedConnectionPool({
  url,
  ca = null,
  size = 4,
  applicationName = 'eternyx-agent',
  idleTimeoutMs = 30000,
  acquireTimeoutMs = 5000,
  connect,
  clock = Date.now
} = {}) {
  if (!Number.isInteger(size) || size < 1) throw Error(POOL_SIZE_INVALID);
  if (typeof connect !== 'function') throw Error('POOL_CONNECT_REQUIRED');

  const waiters = [];
  const idle = [];
  const busy = new Set();
  let opened = 0;
  let closed = false;
  let totalAcquired = 0;
  let totalTimedOut = 0;
  let totalDiscarded = 0;

  const evictExpiredIdle = () => {
    const now = clock();
    while (idle.length > 0) {
      const entry = idle[0];
      if (now - entry.since < idleTimeoutMs) break;
      idle.shift();
      opened -= 1;
      totalDiscarded += 1;
      Promise.resolve(entry.client.close()).catch(() => {});
    }
  };

  const openOne = async () => {
    opened += 1;
    try {
      const client = await connect({ url, ca, applicationName });
      return client;
    } catch (error) {
      opened -= 1;
      throw error;
    }
  };

  const handToWaiter = client => {
    const waiter = waiters.shift();
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    busy.add(client);
    waiter.resolve(client);
    return true;
  };

  const acquire = async () => {
    if (closed) {
      const error = Error(POOL_CLOSED);
      error.code = POOL_CLOSED;
      throw error;
    }
    totalAcquired += 1;
    evictExpiredIdle();

    if (idle.length > 0) {
      const entry = idle.shift();
      busy.add(entry.client);
      return entry.client;
    }
    if (opened < size) {
      const client = await openOne();
      busy.add(client);
      return client;
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        totalTimedOut += 1;
        const error = Error(POOL_ACQUIRE_TIMEOUT);
        error.code = POOL_ACQUIRE_TIMEOUT;
        reject(error);
      }, acquireTimeoutMs);
      waiters.push(waiter);
    });
  };

  // A connection is returned healthy or discarded, never guessed at. A caller
  // that knows its connection broke passes `{ broken: true }`.
  const release = (client, { broken = false } = {}) => {
    if (!busy.has(client)) return;
    busy.delete(client);
    if (broken || closed) {
      opened -= 1;
      if (broken) totalDiscarded += 1;
      Promise.resolve(client.close()).catch(() => {});
      if (!closed) handToWaiterFromNothing();
      return;
    }
    if (handToWaiter(client)) return;
    idle.push({ client, since: clock() });
  };

  // When a busy connection is discarded and a waiter is queued, a fresh one is
  // opened to serve it, so the bound is still respected.
  const handToWaiterFromNothing = () => {
    if (waiters.length === 0 || closed) return;
    if (opened >= size) return;
    const waiter = waiters.shift();
    clearTimeout(waiter.timer);
    opened += 1;
    connect({ url, ca, applicationName })
      .then(client => {
        busy.add(client);
        waiter.resolve(client);
      })
      .catch(error => {
        opened -= 1;
        waiter.reject(error);
        handToWaiterFromNothing();
      });
  };

  // Run a function with a checked-out connection and always return it, healthy
  // on success and discarded on failure.
  const withConnection = async (fn) => {
    const client = await acquire();
    try {
      const result = await fn(client);
      release(client);
      return result;
    } catch (error) {
      release(client, { broken: true });
      throw error;
    }
  };

  // A caller that wants to know the connection is alive before using it. The
  // health check is a round trip and is not done on every checkout.
  const healthy = async () => {
    if (idle.length === 0) return { ok: idle.length > 0, open: opened, busy: busy.size };
    const entry = idle[0];
    try {
      await entry.client.query('SELECT 1 AS ok');
      return { ok: true, open: opened, busy: busy.size };
    } catch {
      idle.shift();
      opened -= 1;
      totalDiscarded += 1;
      Promise.resolve(entry.client.close()).catch(() => {});
      return { ok: false, open: opened, busy: busy.size };
    }
  };

  const stats = () => ({
    size,
    opened,
    idle: idle.length,
    busy: busy.size,
    waiting: waiters.length,
    totalAcquired,
    totalTimedOut,
    totalDiscarded,
    closed
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      const error = Error(POOL_CLOSED);
      error.code = POOL_CLOSED;
      waiter.reject(error);
    }
    const toClose = idle.splice(0, idle.length).map(entry => entry.client);
    opened -= toClose.length;
    await Promise.all(toClose.map(client => Promise.resolve(client.close()).catch(() => {})));
  };

  return { acquire, release, withConnection, healthy, stats, close };
}
