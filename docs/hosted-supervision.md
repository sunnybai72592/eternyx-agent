# Reliable hosted execution and supervision

A worker that stops answering is not an error message. It is a process that
stopped, a lease that will expire, and a piece of work whose outcome nobody
knows. The hard part is not noticing the death — it is deciding what may be
done again, because "it crashed" and "it crashed *after* it did the thing"
lead to opposite answers.

So the supervision plane keeps the **attempt** and the **decision**, and it
refuses to guess.

* `src/muse/hosted-supervisor.mjs` — the hosted store: the work item, the
  attempt, the fence, the decision.
* `src/muse/supervision-runner.mjs` — the supervisor's loop around one
  attempt: start it, watch it, and decide when it dies.
* `src/muse/supervisor-host.mjs` — one attempt, running as its own process.
* `src/hosted-supervision-drill.mjs` — the drill, against a real database.
* `src/hosted-supervision-cli.mjs` — the operator entry point.
* `db/hosted-supervision-candidate.sql` — the reviewed supervision schema.
* `supabase/migrations/20260106001200_agent_supervision.sql` — the hosted
  migration generated from it, and its manual rollback beside it.
* `test/hosted-supervision.test.mjs` — the offline half.

## The three records

| record | what it answers |
| --- | --- |
| **work item** | what the work is, where it is in its life, how many attempts it has had, who holds it now and with what fence |
| **attempt** | how far one try got (`claimed`, `effect_started`, `effect_done`) and how it ended (`succeeded`, `failed`, `interrupted`) |
| **supervisor event** | what the supervisor was asked to do, and what it decided |

The life of a work item is `pending` → `running` → (`retry_wait` → `running`)*
→ `succeeded` | `failed` | `reconciliation`.

## The phase is what makes a crash decidable

The host writes `effect_started` **before** the effect happens. That single
ordering is what separates two very different deaths:

| the attempt died at | may the effect have happened? | what the supervisor does |
| --- | --- | --- |
| `claimed` | no — the effect was never begun | reschedule after a backoff |
| `effect_started` | **maybe** | read the effect back, then decide |
| `effect_done` | **maybe** | read the effect back, then decide |

Reading the effect back turns "maybe" into a fact for a **keyed** effect: the
effect is written under its key, so asking for the key answers whether it
happened. For an effect that cannot be read back there is no such answer, and
the item goes to `reconciliation` and waits for a person.

**An interruption whose outcome is unknown is never retried.** That is the
whole point of the plane: a retry of an ambiguous interruption is how one
piece of work happens twice.

## The fence and the lease

The work item holds a **fence token**, and it is monotonic: every handover
raises it. Every write that depends on ownership carries the fence, so a
worker that was displaced is **locked out**, not merely slow — it gets
`SUPERVISION_FENCE_LOST` and its work stops.

The **lease** is a timestamp, not a lock:

* a live lease held by another worker is refused with `WORK_ITEM_HELD` — that
  worker is working on it;
* a lease that has run out may be taken over, with a higher fence;
* an item that is waiting for its next attempt is refused with
  `WORK_ITEM_NOT_DUE` until the backoff has passed, so a backoff is a backoff
  and not a suggestion;
* an item that is `succeeded`, `failed` or in `reconciliation` is not runnable
  again: `WORK_ITEM_NOT_RUNNABLE`.

## The retry decision is the shared one

`src/retry-policy.mjs` is the only place in the system that says what
"retryable" means. The supervision plane imports it, so a supervision retry
and a scheduler retry cannot disagree about the same failure code:

* a **terminal** failure (`GOVERNANCE_DENIED` and anything else outside the
  shared retry list) ends the item at `failed`, with no further attempt;
* a **retryable** failure is scheduled again after an exponential backoff with
  jitter, until the retry budget is spent: `RETRY_BUDGET_EXHAUSTED`.

## The supervisor's loop

`superviseAttempt` starts an attempt and waits for it:

* the attempt **finished on its own** → the work is done, and nothing is taken
  over;
* the attempt **died** → the supervisor takes the item over, which raises the
  fence and locks the dead worker out, then asks whether the effect happened
  and decides from that answer alone.

The evidence that a worker died is the **exit of the process the supervisor
started**. The database cannot check it, and the takeover says so in the event
log: the reason is `WORKER_DIED`, and the fence moves.

## The account boundary

Every row is bound to an **account** as well as to an actor and a tenant. The
account comes from the session the server resolved, never from the caller: a
caller that names a different account is refused with `ACCOUNT_MISMATCH`, and a
revoked session reads nothing (`ACCESS_REVOKED`). Another tenant sees nothing,
and another account in the same tenant sees nothing.

## The drill

`npm run hosted:supervision:rehearsal` runs the drill against the rehearsal
database. It starts real processes, and it **kills** them — the kernel takes
them, with no handler, no flush and no goodbye — and it checks:

1. The worker performed its effect and was then killed (`SIGKILL`). The
   supervisor noticed, took the item over, read the effect back, found it
   there, and settled the work: **one attempt, one effect**, and it is never
   attempted again.
2. The worker was killed before its effect. The work is **rescheduled** after
   a backoff, the backoff is real (`WORK_ITEM_NOT_DUE` before it passes), and
   the second attempt does the work: **two attempts, still one effect**.
3. A worker that is **displaced** while it is still running: a live lease is
   not taken away from it (`WORK_ITEM_HELD`), the lease expires, the second
   host takes the item with a higher fence, and the displaced host cannot come
   back (`SUPERVISION_FENCE_LOST`). The effect still happened once.
4. A failure the shared policy calls **terminal** ends the item at `failed`,
   is not retried, and cannot be run again
   (`WORK_ITEM_NOT_RUNNABLE`).
5. Another tenant sees nothing.
6. Another account in the same tenant sees nothing.
7. A host that names an account it does not hold the session for is refused
   with `ACCOUNT_MISMATCH`, and a revoked session reads nothing:
   `ACCESS_REVOKED`.

Then the drill deletes only its own rows, verifies that the counts are zero,
drops only the schemas it created itself, and computes its verdict *after* the
cleanup — so a cleanup that failed can never be reported as a pass.

The credential and the session token never reach a command line. They go into
the child's environment, which is not in the process list, and the report
carries neither.

## What this does not close

This drill proves that a dead worker is noticed, that the fence moves, and
that an attempt is repeated only when the effect can be shown **not** to have
happened — and nothing more.

It does not prove that the effect is the real one. The effect is a file in a
scratch directory, and a file is a stand-in for a provider, not a provider.
For the result to hold in production, the external system has to have the
same two properties: an idempotency key it will accept, and a way to ask it
what it did with that key. An effect without those two properties cannot be
made exactly-once from here, and the honest answer for it is
`reconciliation`, not a retry.

It does not handle a worker that is **slow** rather than dead. A live lease is
not taken away from a worker that is still working, so a host that hangs holds
its item until the lease expires. There is no heartbeat daemon here, and no
fleet: the drill is what starts the next attempt.

It does not make the decision *for* the operator. The takeover rests on the
supervisor's observation of a process exit, and the database cannot verify
that observation; it records it, with its reason, and nothing more.

It does not encrypt the rows at rest and it has no retention policy.

It uses the rehearsal database and not the canonical project unless the
operator names the canonical one, and the release gate still reports
`productionReady: false`.
