# The cross-host lease

The durable mission scheduler owns the truth about who may run what. It is a good ledger, but it can only see the process it runs in. Two hosts on two machines, both talking to one shared store, both believing they own the same queue, is the classic double-execution bug — and a local file lock cannot fix it, because each host has its own filesystem.

Phase F adds the lease: a named, fenced, expiring right to be the one host that runs a shared resource.

```
acquire -> renew -> release
```

Three rules do the work, and all three are enforced by the schema, not only by the calling code.

**1. Acquisition is exclusive.**

The hosted candidate serializes the contenders on a transaction-scoped advisory lock derived from the lease name, then takes the row lock, and only then reads the current holder. The order matters: the advisory lock makes the "does the row exist yet" case safe, and the row lock makes the read-and-write of the holder one atomic step. Two hosts cannot both observe a free lease, so the second one is told `LEASE_HELD` instead of silently taking it.

**2. Every acquisition is fenced.**

The fence is a monotonically increasing token per lease name. A holder whose lease expired and was taken over can neither renew nor release, because its fence is no longer the current one. The stale host is fenced *out*, not warned. `LEASE_FENCE_LOST` is the answer, and it is the answer for a wrong holder and a wrong fence alike.

**3. Expiry is explicit.**

A lease that runs out is reaped by `expire_due()`, and the reaping is an event in a hash-chained log. Expiry is never silent: the history shows why the lease changed hands.

## The two stores

| | Local rehearsal | Hosted candidate |
| --- | --- | --- |
| File | `src/hosted-lease.mjs` | `db/hosted-lease-candidate.sql` |
| Store | SQLite, one file | PostgreSQL, one schema |
| Cross-host guarantee | none — one filesystem | advisory lock + row lock |
| Contract | the same three rules | the same three rules |

The local store is a rehearsal, not a distributed lock. It cannot arbitrate between real hosts, and it does not pretend to. What it does is make the semantics executable and testable offline, so the hosted candidate and the local runtime are held to *one* contract instead of two drifting ones. Every rule above is asserted in both.

The hosted candidate is a review candidate, not a deployment. It is dormant: no policies, no API grants, no workers, no credentials, and every function is revoked from `anon`, `authenticated` and `service_role`.

## The hosted migration

The candidate is generated into the hosted migration set rather than hand-written there:

```
node scripts/build-hosted-migration.mjs
```

produces `supabase/migrations/20260106000300_cross_host_lease.sql` and the matching `supabase/rollback/20260106000300_cross_host_lease.down.sql`. The rollback drops the schema, because the schema is private to the Agent.

The rehearsal proves the whole loop on a disposable local PostgreSQL — apply, roll back, reapply — and the lease acceptance script runs against the *generated* migration, not only against the candidate it came from:

```
node scripts/rehearse-hosted-migration.mjs
```

## The operator surface

```
node src/hosted-lease-cli.mjs holders
node src/hosted-lease-cli.mjs inspect queue:objectives
node src/hosted-lease-cli.mjs events 50
node src/hosted-lease-cli.mjs verify
node src/hosted-lease-cli.mjs expire
```

The path comes from `ETERNYX_HOSTED_LEASE_PATH`. The CLI reads the store and lets an operator rehearse the fencing rules by hand. It never holds a lease on the operator's behalf and never guesses a fence.

## Failure codes

| Code | Meaning |
| --- | --- |
| `LEASE_HELD` | A live lease is held by another host. |
| `LEASE_FENCE_LOST` | The fence is no longer current: the host was taken over. |
| `LEASE_EXPIRED` | The lease ran out and cannot be renewed back to life. |
| `INVALID_LEASE_NAME` | The lease name is not a valid resource name. |
| `INVALID_LEASE_HOLDER` | The holder identity is not valid. |
| `INVALID_LEASE_FENCE` | The fence is not a positive integer. |
| `INVALID_LEASE_TTL` | The lease duration is outside the allowed range. |

## What this does not do

It does not make the system distributed. One shared database is still one failure domain, and the hosted candidate is still only a candidate. It does not replace the scheduler's own lease — that lease guards a work item inside one ledger, and this one guards a *resource* between hosts. And it does not run unattended: nothing in this phase acquires a lease on its own, and the continuous autonomy supervisor from phase E still claims work through the durable scheduler rather than through the cross-host lease.
