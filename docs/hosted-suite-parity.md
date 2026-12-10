# The Phase Z and Phase AB suites, hosted

Phase Z proved that two hosts cannot both run the same work: two operating
system processes, one SQLite file, one exclusive lease, a monotonic fence,
and a host that was replaced could neither renew nor release the work it
once owned. Phase AB proved that the Agent can carry a real piece of business
work: the EMEA/AMER invoice register was reconciled through eight reviewed
steps and an independent adjudicator decided the outcome.

Both proofs were local, and local proofs do not transfer to foreign
infrastructure by themselves. A file lock cannot arbitrate between two
machines. A local store cannot be a shared queue. Phase AD-5 runs the same
two suites against a hosted PostgreSQL and changes nothing else: the same
contract, the same graph, the same adjudicator, the same refusals.

## The cross-host lease, hosted

`src/hosted-lease-runtime.mjs` is the Phase Z contract over a real
connection. It calls the reviewed functions in the `eternyx_agent_lease`
schema — `acquire`, `renew`, `release`, `expire_due`, `verify_chain` — and
the rules are the schema's rules, not the application's. Two hosts that both
believe they own the queue are told by the database that the lease is held,
and a host whose lease was taken over is fenced out by the database rather
than warned by the application.

`src/hosted-lease-runtime-drill.mjs` runs it with two separate connections
standing in for the two hosts:

- the first host takes the lease and is given fence one;
- the second host contends for the same lease and is refused `LEASE_HELD`;
- the holder renews, and a renewal of a lease that has run out is refused
  `LEASE_EXPIRED`;
- the expiry is reaped and recorded, never silent;
- the second host takes the lease over with a strictly higher fence;
- the replaced host is fenced out of the lease it once owned: its renewal is
  refused `LEASE_FENCE_LOST` and its release is refused `LEASE_FENCE_LOST`;
- the whole event history recomputes through `verify_chain()`.

The tenant binding is derived, not stored. The lease schema has no tenant
column, so the tenant's identity is carried in the lease name, which the
schema itself bounds and validates. Two tenants computing the same work name
compute two different lease names, and the drill proves it: the second
tenant's lease is a separate row with its own fence, and the first tenant's
lease is untouched by it.

## The business acceptance, hosted

`src/hosted-business-acceptance.mjs` is Phase AB against the hosted
database. The graph is `businessGraph()` — the same eight reviewed steps,
the same tools, the same dependencies — and the adjudicator is
`createBusinessOutcomeAdjudicator()` — the same independent reading of the
reviewed register.

This needed one change in the reviewed SQL. The hosted supervised runtime
could recompute `math.sum` and `text.stats`, and `validate_graph` accepted
only those two tools, so the Phase AB graph could not be recomputed by the
hosted database at all. `expected_task_output` now also implements
`math.summary` (`count`, `sum`, `min`, `max`) and `text.find` (the count of
non-overlapping literal occurrences, counted the way the local tool counts
them), and `validate_graph` accepts both with bounded inputs. The
acceptance file `db/supervised-acceptance.sql` proves the recomputation on
the database that runs it.

The verdict is still the adjudicator's, and the controls are still the
controls:

- the eight steps run, are checkpointed durably and are settled as completed;
- the database recomputes every receipt from the reviewed graph with its own
  independent implementation before storing it, and the adjudicator then
  decides the outcome from the stored receipts;
- the hosted negative control: a receipt whose input disagrees with the
  reviewed graph is refused by the database with `INVALID_CHECKPOINT`;
- the drift control: the same graph over a register that disagrees with the
  reviewed one by ten units still verifies every step, and the business
  verdict is still `not_verified` with `CRITERION_NOT_MET`, because the
  business truth did not move;
- the missing-evidence control: no receipts is `insufficient_evidence` with
  `NO_VERIFIED_RECEIPTS`, never a pass.

## What was actually proven

On the canonical project `devnstkszrtftfvcunwo`, over the pooled route and a
verified TLS channel, and on the managed rehearsal database, both PostgreSQL
17.12:

- the lease drill passed on both hosts: `LEASE_HELD`, `LEASE_EXPIRED` and
  two `LEASE_FENCE_LOST` refusals, a fence that rose from one to two across
  the takeover, a chain of five entries that verified, and a second tenant
  that named its own lease;
- the business acceptance passed on both hosts: eight durable checkpoints, a
  verdict of `verified` with all four business criteria met, the hosted
  negative control refused with `INVALID_CHECKPOINT`, the drift control
  `not_verified` with `CRITERION_NOT_MET`, and the missing-evidence control
  `insufficient_evidence`;
- `modelCalls` was 0 on both runs, and `externalActions` was false;
- both databases were left as they were found: the lease rows the drill
  created were removed, the missions and checkpoints the acceptance created
  were removed, both slot rows were present and free, and the identity the
  acceptance provisioned was removed.

The release gate records the offline half of this as
`hosted-phase-z-and-ab-suites-run-against-the-hosted-database`, and
`test/hosted-lease-runtime.test.mjs` and
`test/hosted-business-acceptance.test.mjs` hold the store's mapping, the
tenant derivation, the graph parity and the drill's assertions in place.

## What this does not close

- The lease drill's two hosts are two connections on one machine. A network
  partition between them — the case where both hosts believe they hold the
  lease — is not exercised, and the advisory lock and the row lock are what
  stand in for it.
- The lease schema carries no tenant column and no row level security
  policy, so the tenant binding is by name and not by policy. The connection
  role on the hosted project bypasses row level security, so the refusals
  proved here are the refusals of the functions and not of a policy.
- The lease event log is append-only, so the drill's history is a permanent
  record of the run. The lease rows are removed and the events are not, and
  the report says so rather than claiming a clean database.
- The adjudicator is local code running on the machine that made the claim.
  A compromised host still owns the verdict; hosting the evidence does not
  change that.
- The tools that produced the receipts are deterministic local functions. The
  database verifies a computation, not a capability it granted, so a
  capability the database did not exercise is still unproven.
- No model was consulted and no network other than the hosted database was
  exercised. `modelCalls` is 0 and that is a fact about this run.
- The business acceptance ran as one owner. Two tenants sharing one queue is
  what the lease drill covers; the business reconciliation did not run
  concurrently for two tenants.
- The release gate runs offline and cannot reach a hosted database. The gate
  proves the shape of the path; the evidence that a database was exercised
  lives in this record and in `docs/release-evidence.md`.
