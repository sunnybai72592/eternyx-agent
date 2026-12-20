# Hosted recovery

A mission that only lives in the process that is running it is not durable.
It is durable in the way a piece of paper on a desk is durable: until the
person holding it puts it down. The moment that process is killed — and a
host is killed, not asked — the mission is gone, including the parts nobody
had written down yet.

This page is about the plane that keeps a mission's *state* where a second
process can reach it, and about the drill that proves a mission survives the
death of its host.

* `src/muse/hosted-execution-store.mjs` — the execution plane.
* `src/muse/external-effect.mjs` — the controlled effect and its read-back.
* `src/muse/recovery-host.mjs` — one host, running as its own process.
* `src/hosted-recovery-drill.mjs` — the drill, against a real database.
* `src/hosted-recovery-cli.mjs` — the operator entry point.
* `db/execution-candidate.sql` — the reviewed execution schema.
* `supabase/migrations/20260106000800_agent_execution.sql` — the hosted
  migration generated from it, and its manual rollback beside it.
* `test/hosted-recovery.test.mjs` — the offline half.

## The state a killed host leaves behind

The mission plane (`src/muse/hosted-thread-store.mjs`) keeps the thread, the
turns, the charges and the audit entries. It does not keep the state the
mission is *in*, and the state is what a killed host leaves behind:

* is the mission waiting for an approval, or was the approval granted?
* has the controlled action already happened?
* does a receipt exist for it, or only an intention to do it?
* who owns the right to finish it, and how do we know they are still alive?

The execution plane (`eternyx_agent_execution`) answers those four:

* an **execution** row — the account that owns the mission, the plan, the
  hash of that plan, and the state the mission is in;
* an **approval** row — who claimed it and whether it was decided, with the
  claim and the decision kept apart, because a worker that claimed an
  approval and died has decided nothing;
* a **claim** row with a **fence** — the worker that owns the mission, the
  fence token that proves it is the current owner, and when the claim goes
  stale. A second worker that finds a live claim is refused; a second worker
  that finds a stale one takes the mission with a *higher* fence, and every
  write the old owner attempts carries the lower fence and is refused. That
  is fencing: the old owner is not merely slow, it is locked out;
* an **effect intent**, written *before* the effect happens, and a **receipt**,
  stored under a key.

The effect itself is deliberately **not** a row. The effect is something
outside the database — a file, a message, a purchase — and a row saying
"done" proves nothing about the thing itself. Whether the effect happened is
answered by reading the effect back.

## Two kinds of effect

`src/muse/external-effect.mjs` is a directory of files, standing in for an
external system. It has exactly two behaviours, and the difference between
them is the whole point:

* a **keyed** effect writes one file under its idempotency key. Writing it
  again is the same file, and it can be *read back*: a recovered worker looks
  before it acts, and what it finds is a fact, not a guess;
* an **unkeyed** effect writes a new file every time and **cannot be read
  back**. The worker can count the files, but a count it cannot attribute to
  its own attempt is exactly the uncertainty that must not be resolved by
  acting again.

So a recovery that finds an unkeyed effect in flight does not repeat it. It
puts the mission into `reconciliation_required` and stops. A system whose
effects can be keyed and read back can be made exactly-once; a system whose
effects cannot be cannot, and the honest answer there is a person, not a
retry.

## The drill

```
npm run hosted:recovery:rehearsal
```

The drill spawns real operating-system processes. It does not drop a
function reference and call it a crash.

For each boundary, it:

1. starts Host A as its own process and lets it reach the boundary;
2. kills it with `SIGKILL` — or lets it kill itself inside a transaction —
   and **confirms that the process is really gone**;
3. waits for the dead host's lease to run out;
4. starts Host B as a fresh, independent process, with nothing in its memory
   but the command line;
5. watches Host B read the mission out of the database, prove that it owns
   the plan and the account, grant the pending approval, perform the
   controlled action, record the charge and the audit entry, and finish the
   mission;
6. replays the approval and the execution request, and checks that the
   replay changed nothing.

The boundaries are the moments where a crash is interesting:

| boundary | what the database holds when the host dies |
| --- | --- |
| `waiting_for_approval` | the mission, the plan, an undecided approval |
| `after_approval_claim` | an approval claimed by a worker that never decided it |
| `after_approval_persisted` | a decided approval, and nothing done |
| `after_effect_before_receipt` | the action happened; the receipt did not |
| `during_charge` | a charge written inside a transaction that never commits |
| `during_audit` | an audit entry written inside a transaction that never commits |
| `after_effect_unkeyed` | an action that cannot be read back |

Then the drill counts. **One** authorised action, **one** logical charge,
**one** completion receipt, **one** completion audit event. Not "at most
one": a recovery that produces zero actions has lost the work, and a recovery
that produces two has done it twice.

Around the recovery it also runs:

* **the race** — two independent workers, one mission. Exactly one of them
  claims it; the other is refused with `CLAIM_HELD`; the action, the charge
  and the audit entry happen once;
* **the tenant** — a worker in another tenant does not find the mission at
  all (`EXECUTION_NOT_FOUND`);
* **the account** — a worker with a live session of the owner, but another
  account id, is refused (`ACCOUNT_MISMATCH`);
* **revoked access** — a revoked session cannot recover a mission
  (`ACCESS_REVOKED`);
* **cancellation** — a cancelled mission is not finished by anybody
  (`MISSION_CANCELLED`);
* **the database itself** — the connection is terminated underneath a working
  host. The host fails, the mission is left in a state the next host can see,
  and the next host finishes it once.

The drill cleans up only what it created: its own rows, and the schemas it
created. A schema that was already there is left alone. The verdict is
calculated **after** the cleanup, so a cleanup that failed can never be
reported as a pass.

The credential and the session token never reach a command line — they go
into the child's environment, which is not in the process list.

## What this does not close

It proves that a mission survives the death of one host and is finished by
another, against a real database, with real processes. It does not make the
agent's deployment restartable: nothing here starts a host, notices that one
died, or reschedules the mission — that is the supervisor's job, and a later
gate.

It does not make an external effect exactly-once. The effect here is a
directory of files. For the result to hold in production, the real external
system has to have the same two properties: an idempotency key it will
accept, and a way to ask it what it did with that key. An effect without
those stays uncertain, and the honest answer there is reconciliation, which
is what the unkeyed boundary demonstrates.

A process killed with `SIGKILL` does not lose the operating system's buffers
of a socket, so a write the database has already received may still be
committed. The drill therefore checks the database after every kill rather
than assuming, and the assertions are about the outcome the database
actually has — not about a particular one.

The identities it creates are drill identities in the rehearsal database, not
people. It does not encrypt the rows at rest, it does not replicate, and it
has no retention policy for a mission a person asked to be forgotten. It does
not prove the hosted memories, the hosted cost ledger or the unified
lifecycle, so this slice did not close the deployment gate P3, and the release
gate still reports `productionReady: false`.
