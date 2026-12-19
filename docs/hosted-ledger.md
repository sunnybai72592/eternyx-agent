# Hosted cost ledger

The local ledger (`src/cost-ledger.mjs`) is one SQLite file on one machine. It
enforces the financial limits — a mission's ceiling, a reservation, a
settlement — outside model control, so a prompt cannot raise a limit or
silence a spend. That part matters more than the storage.

What the file cannot do is be enforced by anyone else. A ledger in a file on
one machine is a ledger that only that machine can enforce, while the
mission's own charges live in a hosted database, so the two are reconciled by
a comparison (`reconcileMissionCost`) rather than by one table.

This page is about the hosted ledger, and about the drill that proves the
money is a hosted record.

* `src/muse/hosted-cost-ledger.mjs` — the hosted ledger.
* `src/muse/hosted-cost-reconciliation.mjs` — the reconciliation.
* `src/muse/ledger-host.mjs` — one host, running as its own process.
* `src/hosted-ledger-drill.mjs` — the drill, against a real database.
* `src/hosted-ledger-cli.mjs` — the operator entry point.
* `db/ledger-candidate.sql` — the reviewed ledger schema.
* `supabase/migrations/20260106001000_agent_ledger.sql` — the hosted migration
  generated from it, and its manual rollback beside it.
* `test/hosted-ledger.test.mjs` — the offline half.

## The rules, unchanged

The hosted ledger keeps the local ledger's rules exactly:

* the **ceiling** is established once per mission and can never be raised;
* a reservation that would exceed the ceiling is refused **in the same
  transaction** that would have created it, so no partial state survives;
* a settlement above the reserved amount is refused rather than silently
  charged;
* a charge can never exceed what was reserved, so the ledger cannot spend
  money that was never committed;
* closing a mission settles the actual cost and releases the remainder, and
  both are recorded, so the trail accounts for the whole reservation;
* amounts are integer **micro-USD**: no float rounding can produce a partial
  or a negative charge.

## The money trail

A **mission row** holds the account that owns the money, the mission, the
ceiling, what is reserved, what is settled and the state (`open`, `settled` or
`cancelled`).

A **charge row** is one immutable entry in the trail: a reservation, a
settlement or a release, with the amount and the time. Charges are
append-only — nothing in the ledger updates or deletes one — and the state is
a sum of the trail rather than a replacement for it.

The account is **bound to the ledger** at creation, the same way the memory
plane binds it: the money belongs to a person, and two accounts in one tenant
do not share a purse.

## Two hosts, one ceiling

The state changes happen under a row lock (`select ... for update`) inside a
transaction. Two hosts reserving against the same mission at the same time
cannot both pass the ceiling check: the second one waits for the first
transaction and then sees the reservation that was already made.

## The reconciliation

`src/muse/hosted-cost-reconciliation.mjs` compares two records of the same
money: the ledger's own settlement and the mission plane's charges, which are
written by different code, for different reasons. Nothing in the database
forces them to agree, so the comparison says plainly when they do not — the
difference, in micro-USD, and a `reconciled: false`.

A mission that never opened is **not** reconciled: there is nothing to
reconcile against, and reporting zero equal to zero would be a claim about a
mission that does not exist.

## The drill

`npm run hosted:ledger:rehearsal` runs the drill against the rehearsal
database. It starts Host A as its own operating-system process and Host B as
a **separate, independent** one, and it checks eleven things:

1. Host A opens a mission's money with a ceiling of 1 000 000 micro-USD,
   reserves 400 000 and charges 400 000.
2. Host B reads back the same ceiling, the same settlement, the same
   reservation and the same two-entry trail.
3. The settlement reconciles against the mission plane's charges, which were
   written by different code: the difference is zero.
4. The ceiling holds — a reservation past it is refused with
   `COST_LIMIT_EXCEEDED` — and a second attempt to open the same mission with
   a larger ceiling returns the original ceiling.
5. A settlement above the reservation is refused with
   `SETTLEMENT_EXCEEDS_RESERVATION`.
6. Two hosts reserving 600 000 against a ceiling of 1 000 000 at the same
   time: one succeeds, one is refused, and the money trail accounts for one
   reservation.
7. Closing a mission settles 400 of a 1 000 reservation, releases the 600, and
   the trail has three entries: reserved, settled, released.
8. Another tenant sees nothing.
9. Another account in the same tenant sees nothing.
10. A host that names an account it does not hold the session for is refused
    with `ACCOUNT_MISMATCH`.
11. A revoked session reads nothing: `ACCESS_REVOKED`.

Then the drill deletes only its own rows, verifies that the counts are zero,
drops only the schemas it created itself, and computes its verdict *after*
the cleanup — so a cleanup that failed can never be reported as a pass.

The credential and the session token never reach a command line. They go into
the child's environment, which is not in the process list, and the report
carries neither.

## What this does not close

This drill proves that the money is recorded, shared, bounded and reconcilable
across processes and hosts — and nothing more.

It does not prove that the money was **spent**: the settled amount is what
the agent *claimed*, and nothing here compares it with a provider's bill. A
drift between the claim and an invoice is outside this schema entirely.

It does not repair anything. A reconciliation is a comparison, not a fix: it
does not make the two records agree, it does not say which of them is right,
and it does not refund or re-charge anything. A difference is a finding for an
operator, not an action.

It does not decide what a mission may cost. The ceiling comes from the caller,
and the ledger only refuses to go past it.

It does not encrypt the rows at rest and it has no retention policy.

It does not make the local ledger and this one interchangeable: they share the
rules, but a mission that only ever touched the local ledger is not in this
table, and the clock this ledger uses is the caller's, so two hosts with
different clocks order their trail differently.

It uses the rehearsal database and not the canonical project unless the
operator names the canonical one, and the release gate still reports
`productionReady: false`.
