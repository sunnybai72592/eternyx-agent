# The production-readiness verdict

## What this is

The release gate used to return `productionReady: false` as a literal. A
literal is honest only by accident: it is right when something is missing and
wrong the moment everything is in place, and it never says what is missing.

`src/readiness.mjs` computes the verdict from a fixed list of conditions, each
bound to a flag the gate sets from a real run. `productionReady` is true only
when every condition is met. When it is false the report names every blocker,
so the answer to "why not yet" is a list and not a sentence.

A condition is met only when its flag is exactly `true`. A flag that is absent,
false, or set by a run that did not reach the thing it claims leaves the
condition unmet, because a skipped gate closes no limitation.

## The conditions

| Condition | Flag | Met when |
|---|---|---|
| hosted-database | `hostedDatabaseVerified` | the hosted suite passed against a real hosted PostgreSQL |
| tenant-isolation | `tenantIsolationVerified` | the tenant policy enforced under a non-bypass role |
| canonical-deployment | `canonicalDeploymentVerified` | the hosted suite passed against the canonical project |
| canonical-authentication | `canonicalAuthenticationVerified` | a signed token bound tenant isolation on the canonical project |
| connection-pool | `connectionPoolVerified` | the pool reused, bounded, evicted and drained against a real database |
| api-role-isolation | `apiRoleIsolationVerified` | no API role can reach the Agent schemas, and the refusal is proven at runtime |
| point-in-time-recovery | `pointInTimeRecoveryVerified` | a base backup and archived WAL were replayed to a chosen moment on a real PostgreSQL |
| managed-point-in-time-restore | `managedPointInTimeRestoreVerified` | a managed provider restored the hosted database to a point in time |
| host-database-partition | `hostDatabasePartitionVerified` | a partition between the hosts and the database was survived |

## The current verdict

The verdict is a computation, so it changes when the evidence changes. With the
connection strings this repository's environment provides, the gate reaches a
real hosted PostgreSQL and eight of the nine conditions are met:

| Condition | State |
|---|---|
| hosted-database | met — the hosted suite reached a real hosted PostgreSQL |
| tenant-isolation | met — the tenant policy enforced under a non-bypass role |
| canonical-deployment | met — the suite passed against the canonical project reference |
| canonical-authentication | met — a signed token bound tenant isolation on the canonical project |
| connection-pool | met — the pool reused, bounded, evicted and drained |
| api-role-isolation | met — no API role reaches the Agent schemas, and the refusal is proven at runtime |
| point-in-time-recovery | met — a base backup plus archived WAL restored to two distinct moments |
| host-database-partition | met — a cut link was survived and recovered |
| managed-point-in-time-restore | **not met** — see below |

The point-in-time recovery **procedure** is met: a drill starts its own
PostgreSQL cluster, archives WAL, and restores a base backup to two distinct
moments — the earlier target excludes the later row, the later target includes
it, and both servers promote out of recovery. That is real engine behaviour and
it needs no provider.

What remains a named boundary is **managed-point-in-time-restore**: a provider's
own restore console, which needs provider-issued credentials this sandbox does
not hold. The condition is kept apart from the one the drill closes on purpose,
so a local engine restore is never read as a managed restore.

The **host-database-partition** condition is met: a local proxy in front of the
real database is cut, the host sees a real connection failure, and it recovers
when the link returns, including the pool discarding the broken connection.

The **api-role-isolation** condition is met: the Agent's private schemas are
reached by the server and never by the public API roles, so no API role has
schema usage, a table grant or a function grant on any Agent schema, and a
session switched to `authenticated` is refused with SQLSTATE `42501`. That is
the correct posture — the tables are private and unreachable through the API by
design, which is a stronger property than running the drills under a non-owner
role would be.

`productionReady` is therefore `false` in a bare checkout and also `false` when
the hosted connection strings are present, because the last condition is a
provider action and not a local one. It is `false` by computation and not by
assertion.

### The last blocker has a drill, and it needs a credential

Closing `managed-point-in-time-restore` needs a provider token and a project, so
the drill exists and runs only when they do. `src/hosted-managed-restore-drill.mjs`
writes a marker row, records the database's own clock as the target, writes a
second row after it, asks the provider to create a branch from that timestamp,
and then reads the restored branch back. The marker must be present, the later
row must be absent, the source must be untouched, and the branch and probe table
must be cleaned up. Only then is the condition met.

```
NEON_API_KEY=... NEON_PROJECT_ID=... DATABASE_URL=... npm run restore:drill
```

In the gate the leg is `a-managed-provider-restored-the-hosted-database-to-a-chosen-moment`.
With `NEON_API_KEY` and `NEON_PROJECT_ID` missing it is `skipped` with
`NO_PROVIDER_CREDENTIALS`, so the condition stays unmet and `productionReady`
stays `false`. It is not asserted either way; it is computed from what ran.
`docs/managed-restore.md` describes the drill and its boundaries.

### The operator CLI

`src/readiness-cli.mjs` reads a gate report and forwards every condition flag.
It used to drop `managedPointInTimeRestoreVerified`, which meant a condition the
gate had proved would still print as a blocker; that is fixed, and a test now
fails if any condition's flag is not read, so the CLI cannot silently drift away
from `READINESS_CONDITIONS`.

## Running it

```
npm run accept:release-local > /tmp/gate.json
npm run readiness /tmp/gate.json
```

or on stdin:

```
npm run accept:release-local | npm run readiness
```

With no input the verdict is derived from no flags, which is the honest answer
when nothing has run: every condition is a blocker.

## What this does not close

A met condition is a claim that a specific drill passed against a real system,
not a proof that the whole platform is correct. This does not close:

- the completeness question: the list is only as complete as the conditions
  someone thought to add, and a missing condition is a silent gap;
- the capacity question: the verdict says nothing about throughput, latency or
  cost, which are measured elsewhere and not gated here;
- the fleet question: a condition proved in one process or one connection is not
  a proof about a deployed fleet.

The hosted-database verdict above is one axis of readiness. The wider
deployment gaps — identity, durable state, a real model provider, secrets and
transport, observability, and a gate that runs the production checks — are
tracked as gates in [Making ETERNYX production ready](deployment-readiness.md).
The identity gate is closed and proved against a real database; the rest are
open.
