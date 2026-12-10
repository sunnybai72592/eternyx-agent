# One mission, one identity, one ledger

Phase W closes the first of the six consolidation objectives: the subsystems
were individually correct and could not be joined back to the same mission.

## The gap

Four planes named the same work in four different ways, and none of them
agreed with the others.

**Identity.** `src/principal.mjs` issued and verified signed principals, and
the governed runtime derived a scope from one — but the derivation was
written out by hand in three separate modules (`src/governed-runtime.mjs`,
`src/mission-protocol.mjs` and, indirectly, the queue), and every other
subsystem took a caller-supplied `{actor,tenant}` label. The label was the
same value the principal had signed, but nothing checked it, and nothing
said so.

**Mission.** The durable queue called it an objective id, the governed
contract called it a mission id, the cost ledger called it a mission id, the
gateway had no idea it existed, and the audit chain carried it as a field
inside a free-form payload that only some writers set. Two subsystems could
be talking about the same work and nothing would connect them.

**Audit.** `src/audit-chain.mjs` was schema 1: `audit_entries` had no
mission column at all. Correlation was a convention inside a payload, so
"which events belong to this mission" was a question about naming discipline
rather than a question about the data.

**Cost.** The cost ledger was keyed by `(actor,tenant,mission_id)` and the
governed runtime, the mission protocol, the execution runtime and the
autonomy runtime all reserved and settled under that id. The gateway did
not. A gateway call could spend real money and appear in no mission's books
at all; the only ceiling above it was the tenant's daily ceiling, so money
spent below the tenant was money nobody could attribute.

## The mechanism

**One derivation of scope.** `src/mission-identity.mjs` exports
`scopeFromPrincipal`, and it is now the only place a scope is derived from a
principal. `createMissionIdentity` binds a mission id to an identity, and
when a principal is supplied the caller's scope is ignored: a record that
mixed the two would be a record nobody could trust.

**One canonical mission id.** The durable queue's objective id is the id the
queue, the supervisor, the checkpoints and the scheduler already agree on, so
it is the canonical mission id, and `canonicalMissionIdFor` states that in one
place instead of assuming it in each. The queue's own view now carries it as
`missionId`.

**Audit correlation is a column.** The audit chain is schema 2: `audit_entries`
has a first-class `mission_id` column with an index, `append` takes the id as
an option, and `missionEntries(missionId)` returns the entries of one
mission as a query rather than as a convention. The mission id is part of the
committed digest, so an entry cannot be re-pointed at another mission without
breaking the chain. A chain written under schema 1 still verifies: the digest
of a row with no mission id is the digest it always was, and only a row that
names a mission commits to it.

**The gateway settles the mission's ledger.** The gateway may be given a
cost ledger. When a call names a mission, the gateway charges that mission's
ledger at the moment the call settles, and a call whose mission cannot pay
is refused with `MISSION_LEDGER_DENIED` rather than spent. The provider's
money is still visible in the call record and in the tenant's daily spend,
because a discrepancy an operator cannot see is worse than one they can. The
planner carries the mission id into every call it makes.

**The two books are joined, and the join is checked.** `reconcileMissionCost`
compares what the ledger settled for a mission with what the gateway spent
for that mission, in integer micro-USD, and reports `reconciled` only when
the two are exactly equal. A mission that was never opened is not
reconciled: there is nothing to reconcile against, and reporting zero equal
to zero would be a claim about a mission that does not exist.

**The acceptance carries it end to end.** `src/mission-acceptance.mjs` now
derives its scope from a verified principal, opens one mission in the ledger
under the canonical id before any billable work, gives the planner that id,
appends every audit event with it, and settles the ledger through the
gateway. Its new stage `one-mission-one-identity-one-ledger` makes the join
falsifiable: a call that belongs to *another* mission is money the tenant
spent and this mission did not, so if the join were by tenant rather than by
mission the two would be indistinguishable. The stage proves they are not.

## The operator surface

`src/mission-identity-cli.mjs` reads the two books and joins them:

```
ETERNYX_INFERENCE_GATEWAY_PATH=... ETERNYX_COST_LEDGER_PATH=... \
  node src/mission-identity-cli.mjs missions
ETERNYX_INFERENCE_GATEWAY_PATH=... ETERNYX_COST_LEDGER_PATH=... \
  node src/mission-identity-cli.mjs reconcile <mission-id>
```

`reconcile` exits with status 2 when the two books disagree, so it can be
used as a check and not only as a report.

## What this does not close

A canonical id is a naming convention enforced by code, not a distributed
transaction. Two subsystems on two hosts can still disagree about whether a
mission id exists until they are joined, and nothing here provides a
cross-host consensus for that; the reconciliation is a comparison a single
process can make between two stores it can open.

The mission id is a label. It grants nothing, it authorises nothing, and it
is not checked against any authority: a caller that knows a mission id can
name it. What stops a caller from spending another mission's money is the
scope the ledger is keyed by and the ceiling it enforces, not the name.

The gateway's ledger is optional, and a gateway opened without one still
records its calls without a mission. Such a call is tenant-level and
belongs to no mission, which is visible in `missionSpend` and in the
reconciliation, but it is money the mission-level books cannot see.

The scope derivation is only as good as the principal that produced it. The
signing key is still distributed by hand, with no rotation and no revocation
list beyond expiry, and the stores are still plaintext SQLite with no
independent trust anchor.

The reconciliation compares two numbers that the same process produced. It
detects a disagreement between the gateway's record and the ledger's record;
it does not detect a shared error in both, and it does not detect money
spent outside the gateway entirely.

Nothing here changes what a mission is allowed to do. The capabilities,
the autonomy limits, the tool authorisations, the model boundary and the
approval rules are unchanged, and the unification makes them easier to
audit rather than easier to bypass.
