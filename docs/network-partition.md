# The network-partition failover drill

## What this is

Every other failover in this repository was two callers on one machine, or two
connections to one database. That proves the contract and it does not prove
what happens when the link between a host and the authority is gone. A file
lock cannot arbitrate between two machines, and a drill that mocks the failure
inside the client proves only that the client handles a mock.

This drill cuts a real link. It is three processes and three sockets:

- `src/partition-lease-server.mjs` — a lease authority on its own TCP port,
  with a hash-chained event log;
- `src/partition-proxy.mjs` — a TCP proxy that forwards real bytes and can be
  severed, at which point every live connection dies and every new one is
  refused;
- `src/partition-host.mjs` — a host that is a separate operating system
  process, reaching the authority over a real socket through its own proxy.

## The sequence

1. Host A acquires the work through proxy A, under fence 1.
2. Proxy A is severed. Host A can no longer reach the authority: its renew and
   its release both fail with a real connection failure, not an injected flag.
3. The lease expires while host A is cut off, which is the only safe reading of
   a host that cannot be reached.
4. Host B, on its own still-connected link, takes the work over under a
   strictly higher fence and is told who held it before.
5. Proxy A is restored. Host A is still refused: its renew is `FENCE_STALE`
   and its settlement is `FENCE_STALE`, so the partition did not let two hosts
   run the same work.
6. Host B settles the work under its own fence, and the authority's chain over
   the whole sequence verifies.

## The evidence

```
node src/network-partition-cli.mjs
```

The drill runs every time; there is nothing to gate, because it never reaches a
network outside this machine. It reports:

| | |
|---|---|
| the partition was cut | `networkPartitionExercised: true` |
| the cut-off host could not renew or release | `hostA.renewedAfterSever: false`, `hostA.releasedAfterSever: false` |
| the takeover was a higher fence | `hostB.takeover: true`, `hostB.fence > hostA.fence` |
| the restored host was fenced out | its renew and settle are `FENCE_STALE` |
| the record verifies | `chainValid: true` |

The honest flags are part of the report, not a comment beside it:

| Flag | Value | Meaning |
|---|---|---|
| `twoMachines` | `false` | the authority and both hosts are on one machine |
| `realRemoteHost` | `false` | "another network" is loopback |
| `hostedDatabase` | `false` | the authority is one process, not a hosted database |
| `authenticatedPrincipal` | `false` | the holder is a label the caller supplies |

## What this does not close

The partition is real at the socket, and the failover is real in the sense that
two hosts did not run the same work. This does not close:

- the network question: the authority is one process on one machine, so
  "another network" is loopback and not a real network, and a severed loopback
  proxy is not a dropped packet on a real link;
- the identity question: the holder is a label the caller supplies and not an
  authenticated principal, so a host that can name itself can claim a slot;
- the clock question: the clock is one clock, so clock skew between hosts is
  not exercised;
- the failure-shape question: the proxy models a clean cut and not packet
  loss, a half-open link or a partition that hangs;
- the liveness question: a partition longer than the lease is indistinguishable
  from a dead host, which is the lease's design and not a bug, but it means a
  slow host loses its work;
- the production question: the release gate still reports
  `productionReady: false`.
