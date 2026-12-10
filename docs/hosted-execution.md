# Hosted execution: one store, two hosts, one authenticated tenant

## What was missing

The hosted subsystem had three contracts and no code that joined them.

* `src/hosted-topology.mjs` planned row-level security for a tenant, but
  nothing in the repository ever set `app.tenant_id` from a verified
  principal. The tenant was a plan.
* `src/durable-scheduler.mjs` kept its ledger in SQLite with no tenant
  column at all, and its recovery path quarantines a lease for a human to
  review. It never replays work automatically and it never arbitrates
  between two hosts.
* `src/hosted-lease.mjs` modelled the cross-host lease, but it is a local
  rehearsal that says in its own comment that it cannot arbitrate between
  real hosts, and nothing in the scheduler ever acquires one.

So the hosted execution path had a contract for takeover and no takeover.

## What this adds

`src/hosted-execution.mjs` is a hosted execution store with the three
properties the contract assumed.

**The tenant comes from a verified principal.** Every read and every write
takes a principal token, verifies it against the signing key, and derives
the tenant from the verified claims. There is no parameter for a caller to
name a tenant. A principal for tenant `beta` does not find tenant
`alpha`'s work: the work is keyed by the tenant the principal signed, and
a work item that belongs to another tenant does not exist for this tenant
rather than being refused, because a refusal would confirm that it exists.

**The work is durable.** It lives in a SQLite file opened with
`synchronous=FULL`, and every write is a `BEGIN IMMEDIATE` transaction. A
work item that a dead process wrote is still there for the next host.

**A second host can take the work over.** The lease is fenced and the
fence is monotonic. A live lease is refused. An expired lease is a
takeover: the fence moves up, the claim changes hands, and the event log
records who replaced whom and at which fence. The host that was replaced
cannot settle the work afterwards — its fence is dead — and a host that
let its lease lapse cannot settle it either, even if nobody has taken it
over, because an expired lease is not a lease. It must claim again and get
a new fence.

Everything that happens to a work item is appended to a hash-chained event
log, and the chain is recomputed on demand and fails closed at the first
break.

## The rehearsal

`src/hosted-execution-rehearsal.mjs` runs the protocol with real operating
system processes, not with a simulation of one.

* Host A is a separate process. It submits work for tenant `alpha` under a
  signed principal, claims it with a lease, and then dies without settling.
* The parent observes that the work survived the death of the process that
  wrote it.
* A principal for tenant `beta` sees nothing at all and cannot even reach
  host A's work.
* The parent waits until the lease has expired. Host B is a second
  separate process. It takes the work over with a strictly higher fence and
  settles it in its own process.
* Host A's fence is dead: its settle attempt is refused.
* The event log spans both processes and verifies.

Twelve assertions, all of them observed rather than asserted by hand.

## Operator surface

```sh
npm run hosted:rehearse          # the two-host takeover rehearsal
npm run hosted:execution -- list  # the tenant's work
```

The store path, the signing key and the principal token come from the
environment (`ETERNYX_HOSTED_STORE`, `ETERNYX_HOSTED_KEY`,
`ETERNYX_HOSTED_TOKEN`), never from the command line, so that a shell
history and a process listing carry neither the key nor the token.

## What this does not close

* The two hosts are two processes on one machine against one filesystem,
  not two machines in separate failure domains.
* No network partition, no clock skew between hosts, no replicated store
  and no database failover were exercised. The store refuses a clock that
  moves backwards, but that is one process noticing its own clock, not two
  hosts agreeing on time.
* No PostgreSQL row-level security was exercised. The tenant here is a
  signed string, not the UUID the hosted policy expects in its session
  claim, so the bridge from a verified principal to `app.tenant_id` is
  still not built.
* The durable scheduler's own ledger still has no tenant column, and the
  takeover path here is a store of its own rather than a takeover of the
  scheduler's queue.
* `hostedExecutionVerified` remains `false` in the release report, and the
  gate records `hostedExecutionRehearsed` separately. A rehearsal on one
  filesystem is not a hosted platform.
* No external action of any kind was taken: nothing was sent anywhere,
  nothing was bought, nothing was published.
