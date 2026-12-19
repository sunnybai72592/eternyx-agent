# Unified mission lifecycle

A mission's state is written in three places: the mission plane's thread
status, the execution plane's state, and the ledger's mission state. Any host
that wants to know "where is this mission?" has to read all three, and two
hosts that read them at different moments can answer differently. That is not
a rounding error: a supervisor that believes a mission is running while
another host has cancelled it will do work nobody wants done.

So the lifecycle is **derived**, never stored. There is no fourth copy of the
truth to drift out of step with the other three.

* `src/muse/mission-lifecycle.mjs` — the rule: the statuses, the transition
  table, and the record that owns each status.
* `src/muse/hosted-mission-lifecycle.mjs` — the hosted store: the claim, the
  fence, the move, and the history.
* `src/muse/lifecycle-host.mjs` — one host, running as its own process.
* `src/hosted-lifecycle-drill.mjs` — the drill, against a real database.
* `src/hosted-lifecycle-cli.mjs` — the operator entry point.
* `db/hosted-lifecycle-candidate.sql` — the reviewed lifecycle schema.
* `supabase/migrations/20260106001100_agent_lifecycle.sql` — the hosted
  migration generated from it, and its manual rollback beside it.
* `test/hosted-lifecycle.test.mjs` — the offline half.

## One status, derived

`deriveLifecycleStatus({thread, execution, ledger})` is a pure function of the
records. The precedence is deliberate:

* a mission that was **cancelled** is cancelled, whatever else says;
* a mission whose effect **cannot be read back** is
  `reconciliation_required`, not running — the execution plane enters that
  state and the thread cannot express it;
* the **thread's own status** is the mission's status: the orchestrator already
  sets it to `waiting` when a mission pauses for a person and to `running` when
  it resumes;
* a mission whose work is **done** is `done`, and it is *settled* only once its
  money has been settled too.

The derivation reads the records in any order and gives the same answer, so two
hosts cannot disagree because they read the records differently.

## The transitions are a table, not a sequence

`LIFECYCLE_TRANSITIONS` says what a mission may become:

```
open          -> running, cancelled
running       -> waiting, done, failed, cancelled
waiting       -> running, cancelled
done          -> settled
reconciliation_required -> running, cancelled
settled, failed, cancelled, unknown -> (nothing)
```

A mission that is done cannot become running again, and a cancelled mission
cannot be resumed. The table is the same for every host, so two hosts cannot
disagree about what is allowed.

Each status has exactly one **owner**: the record that owns it is the record
that an advance writes.

| status | owner |
| --- | --- |
| `open`, `running`, `waiting`, `done`, `failed` | the thread |
| `settled` | the ledger |
| `cancelled` | the execution plane |

An advance writes to the owner and to nothing else: one record, one
transaction, one truth. The other records are read, not written.

## The claim and the fence

The records cannot say who holds the mission's lifecycle right now, so the
lifecycle plane holds it: a **claim** row per mission, naming the worker, a
**fence token** and the moment the lease expires.

* a live claim by another worker is refused with `LIFECYCLE_CLAIMED` — that
  worker is working on it;
* a claim by the same worker refreshes its lease;
* the fence token is **monotonic**: a takeover raises it;
* an advance without a claim is refused with `LIFECYCLE_NOT_CLAIMED`, and an
  advance with a stale fence is refused with `LIFECYCLE_FENCE_LOST`. A host
  that was displaced is **locked out**, not merely slow.

Every transition is appended to a `transitions` table: where the mission was,
where it was sent, by whom, with which fence, and when. The row is appended
*after* the move, so the history says what was asked for — and the record it
points at is the truth about what happened.

## The account boundary

The ledger is the one record in this plane that is bound to an **account**
rather than to a tenant. A mission that the account has no money row for is
not the account's mission, so the thread and the execution are not shown to it
either: they are tenant-scoped, and reading them for an account that does not
own the mission would leak what another account in the same tenant is doing.

The account comes from the session the server already resolved, never from the
caller. A caller that names a different account is refused with
`ACCOUNT_MISMATCH`, and a revoked session reads nothing (`ACCESS_REVOKED`).

## The drill

`npm run hosted:lifecycle:rehearsal` runs the drill against the rehearsal
database. It starts Host A as its own operating-system process and Host B as
a **separate, independent** one, and it checks ten things:

1. Host A opens a mission — its thread, its execution and its money — and the
   mission starts running.
2. Host B reads the same status back from the same records, and the three
   sources it was derived from are the thread's `running`, the execution's
   `approved` and the ledger's `open`.
3. The status is derived, not stored: no record holds a copy of it, and no
   claim existed before any host claimed.
4. Only one host may hold the lifecycle: a second host is refused with
   `LIFECYCLE_CLAIMED`, and after the lease expires the takeover gets a
   higher fence.
5. The displaced host cannot come back with its old fence —
   `LIFECYCLE_FENCE_LOST`.
6. The allowed moves are the ones the table allows, and each one moves the
   record that owns the status: `done` moves the thread, `settled` moves the
   ledger, `cancelled` moves the execution.
7. A settled mission cannot be running again —
   `LIFECYCLE_TRANSITION_REFUSED`.
8. Another tenant sees nothing.
9. Another account in the same tenant sees nothing.
10. A host that names an account it does not hold the session for is refused
    with `ACCOUNT_MISMATCH`, and a revoked session reads nothing:
    `ACCESS_REVOKED`.

Then the drill deletes only its own rows, verifies that the counts are zero,
drops only the schemas it created itself, and computes its verdict *after* the
cleanup — so a cleanup that failed can never be reported as a pass.

The credential and the session token never reach a command line. They go into
the child's environment, which is not in the process list, and the report
carries neither.

## What this does not close

This drill proves that one rule gives one status for a mission, that every
host agrees on it, and that only one host may move a mission at a time — and
nothing more.

It does not make a mission's records move **together**. An advance touches the
record that owns the status and the other records are read, so a mission can
be read in the middle of a move, and two hosts reading at the same moment can
see a mission that is half-moved. One status, not one atomic state.

It does not decide what a mission's status should be. The rule says what the
records say; it does not say whether the mission should be running at all, and
it says nothing about whether the mission did any good.

It does not make a mission's *work* exactly-once. The fence stops a displaced
host from moving the mission twice; it does not stop an external effect that
was already emitted from being emitted again. That is the execution plane's
question, and it is answered there.

It does not encrypt the rows at rest and it has no retention policy.

It uses the rehearsal database and not the canonical project unless the
operator names the canonical one, and the release gate still reports
`productionReady: false`.
