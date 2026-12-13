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

`productionReady` is therefore `false`, and it is `false` by computation and not
by assertion.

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
