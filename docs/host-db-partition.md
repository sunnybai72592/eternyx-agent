# A partition between a host and the database

## What this is

Every hosted drill so far reached the database directly. A real deployment puts
a network between the host and the database, and that network can fail: a route
disappears, a security group changes, a proxy restarts. The release gate named
this as a gap and could not close it, because nothing in the gate ever put a
link between the host and the database that it could cut.

`src/host-db-partition-drill.mjs` does. It stands a transparent TCP proxy in
front of the real database, reaches the database through it with the real host's
certificate verified, proves a query works, severs the proxy so every live
socket dies and every new connection is refused, and proves the host sees a real
connection failure and not an injected flag. It then restores the proxy and
proves the host recovers: a fresh connection works and the pool discards the
broken connection it was holding and opens a new one.

The proxy forwards bytes and does not terminate TLS, so the connection is the
same verified transport a direct connection is; only the path to it is cut.

## What it proves

Against a real hosted PostgreSQL, reached through a loopback proxy whose
certificate is verified against the real host:

| Check | What it means |
|---|---|
| `initialQuerySucceeded` | the database was reachable through the proxy before the cut |
| `queryFailedWhenCut` | the live connection's next query failed with a real connection error (`CONNECTION_CLOSED`), not an injected flag |
| `newConnectionRefusedWhenCut` | a new connection through the cut link was refused |
| `recoveredAfterRestore` | a fresh connection worked after the link returned |
| `poolDiscardedBrokenConnection` | the pool discarded the broken connection and opened a new one after restore |

## Running it

```
SUPABASE_DATABASE_URL_POOLED=postgresql://... npm run partition:db -- --canonical
DATABASE_URL=postgresql://... npm run partition:db
```

It is a leg in the release gate, `a-cut-link-to-the-database-is-survived-and-recovered`,
and its flag `hostDatabasePartitionVerified` feeds the readiness verdict.

## What this does not close

The proxy is loopback and the cut is a destroyed socket, so this is a clean cut.
This does not close:

- the lossy-network question: it does not model packet loss, a half-open link or
  a route that blackholes traffic;
- the real-network question: the network is not the real network between the
  deployment and the database, only a local proxy in front of it;
- the fleet question: it proves one host recovers and not that a fleet does;
- the production question: the release gate still reports `productionReady:
  false` for the one condition it cannot exercise, point-in-time recovery.
