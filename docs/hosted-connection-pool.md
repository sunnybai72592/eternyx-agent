# The hosted connection pool

## What this is

Every hosted path until now opened its own connection and closed it when it was
done: the drills, the acceptances and the CLIs. That is right for a one-shot
drill and wrong for a server. A server that opens a fresh TLS handshake and
SCRAM exchange per request pays for it on every request, and a burst of requests
opens a burst of connections the database has to admit all at once.

`src/hosted-connection-pool.mjs` is the application-layer pool. It is bounded,
so the number of connections a process holds is a constant it declares and not
a function of load. It reuses a free connection before it opens one, waits in a
first-in-first-out queue when every connection is busy, and refuses rather than
opening past its bound. It discards a connection that failed instead of
returning a broken one to the next caller. It evicts a connection that sat idle
too long. It drains: once it is closed, no new acquire succeeds and the idle
connections are closed.

## The rules it keeps

- a checkout hands out one connection to one caller, and two callers never hold
  the same connection at the same time;
- a connection that threw is never handed to the next caller;
- the pool never exceeds its bound, even under a burst;
- a caller that waits past the acquire timeout is told so with
  `POOL_ACQUIRE_TIMEOUT`, and not left hanging;
- closing the pool rejects the waiters with `POOL_CLOSED` and closes what it
  opened.

The pool is written against an injected `connect`, so it is exercised offline
with a fake client (`test/hosted-connection-pool.test.mjs`, ten tests) and
against a real database with the same code.

## Running the drill

```
DATABASE_URL=postgresql://... npm run pool:drill
SUPABASE_DATABASE_URL_POOLED=postgresql://... npm run pool:drill -- --canonical
```

Against a real hosted PostgreSQL it proves, and reports as flags:

| Check | What it means |
|---|---|
| `concurrentCallersIsolated` | concurrent callers got distinct connections and each saw its own value |
| `connectionReused` | after release the next caller got a connection back and no new one was opened |
| `boundRespected` | with every connection busy, one more acquire timed out rather than opening past the bound |
| `healthChecked` | the health check round-tripped against a live connection |
| `idleEvicted` | a connection idle past the timeout was evicted and a later acquire opened a new one |
| `drained` | after close, acquire was refused with `POOL_CLOSED` |

## What this does not close

The pool bounds one process and not the fleet, and two processes each holding
`size` connections still open `2 * size`. This does not close:

- the managed-pooler question: it does not speak the pooler's own protocol, so
  a pooler in front of the database is not exercised;
- the silent-death question: a connection that died while idle is found on first
  use or by the optional health check, not guaranteed at checkout;
- the retry question: it does not retry a caller's query, because a retry is the
  caller's decision and not the pool's.
