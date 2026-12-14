# Continuous autonomy: L4 and L5 as behaviour

L3 delegation exists. It submits a reviewed plan, waits for a human to approve that exact plan, and then runs it. The human is in the loop once per delegation, which is what makes L3 defensible — and also what stops it from being continuous.

L4 and L5 are different in kind, not in degree. L4 is a manager coordinating operations inside delegated limits. L5 is an executive managing continuously under an approved mandate. `src/principal.mjs` carried both levels as limits and gates, and the blueprint status said plainly that they were not implemented as behaviour. `src/autonomy-supervisor.mjs` is that behaviour.

## Where the safety comes from

Not from a human watching. From three properties.

**1. A mandate is installed once, reviewed once, and then runs unattended inside fixed bounds.**

```
install -> approve -> cycles
```

Every bound is checked *before* work is claimed, not after:

| Bound | Range | What it stops |
| --- | --- | --- |
| `level` | 4 or 5 | A mandate below continuous autonomy at all. |
| `authorizedTools` | 1–64 names | The supervisor running a tool the mandate does not name. |
| `maxCycles` | 1–1000 | An unattended loop that never stops. |
| `maxExecutions` | 1–10000 | A mandate from doing an unbounded amount of work. |
| `maxDurationMs` | 1s–24h | A mandate outliving the window it was approved for. |
| `costPerExecutionMicro` / `maxCostMicro` | optional pair | An execution bound that costs money without a money bound. |

A mandate is **unpriced** unless it declares both cost keys. A priced mandate states what one execution costs and the most it may spend in total, both in integer micro-USD, and its manifest carries exactly those two extra keys. A priced mandate whose ceiling is smaller than one execution is `INVALID_MANDATE_COST`, because it could never afford its first execution. When a priced mandate is bound to the authoritative cost ledger, the ceiling is opened and reserved there at approval, each settled (or dead-lettered) execution is charged once, and the mission is closed with the remainder released when the mandate reaches a terminal state. The cycle claims only as much work as the money still allows, and completes the mandate with `MANDATE_COST_BUDGET_EXHAUSTED` rather than overspending.

**2. The mandate is bound to the principal that installed it.**

A mandate may never exceed its principal's level or limits. Production access below L4 is `PRODUCTION_ACCESS_DENIED`; external transactions below L5 is `EXTERNAL_TRANSACTION_DENIED`. A manager cannot install an L5 mandate, and the same two rules the mission contract already enforces apply here. The mandate does not decide what the principal may do.

Only one mandate may be active at a time (`SUPERVISOR_MANDATE_ALREADY_ACTIVE`). Two concurrent unattended mandates would make the bounds meaningless, because each would be counted against its own budget while the host carried the load of both.

**3. Ambiguity is never resolved by the supervisor.**

This is the property that makes unattended operation defensible. If an item is interrupted, the claim is lost, the work is dead-lettered, or the tool is not authorized, the mandate **suspends** and waits for a human. The supervisor is allowed to keep going; it is not allowed to guess.

A claim that could not be *taken* is different: the item is busy, dead or already settled. That is not ambiguity, so the cycle moves on.

## The cycle

The supervisor decides *when* to run and *within what bounds*. The durable scheduler owns *what happens to each item* — the fenced lease, the classified failure, the retry budget and the dead-letter ledger already exist there and are not reimplemented.

Each cycle:

1. Checks the mandate is active, unexpired, within its cycle and execution budgets, and — if priced — within its money ceiling.
2. Asks the source for ready work.
3. Claims each item under the scheduler's fence, refusing anything whose tool the mandate does not authorize, and never claiming more executions than the remaining money can pay for.
4. Executes it and settles it through the scheduler, charging the cost ledger once per settled or dead-lettered execution when priced.
5. Stops on the first ambiguity and suspends.

`pump()` runs cycles until the mandate stops: it runs out of work, exhausts a bound, expires or suspends. The number of cycles is itself bounded, so an unattended loop cannot run forever.

## What the state is

| State | Meaning |
| --- | --- |
| `awaiting_review` | Installed, not yet approved. Inert. |
| `active` | Approved and running unattended. |
| `suspended` | Stopped on ambiguity, a dead letter, or an unavailable cost ledger. Needs a human or a reviewed resume. |
| `completed` | A bound was reached. |
| `expired` | The duration window closed. |

Every state change is written to a hash-chained, append-only event log, and `verify()` recomputes the whole chain. The mandates themselves live in a scope-bound SQLite file that refuses to open against another scope.

## The CLI

```
node src/autonomy-supervisor-cli.mjs install --mandate <mandate.json> --principal <principal.json>
node src/autonomy-supervisor-cli.mjs approve --id <id> --review-hash <hash> --confirmation "APPROVE <hash>"
node src/autonomy-supervisor-cli.mjs resume --id <id> --review-hash <hash> --confirmation "RESUME <hash>" --reason <text>
node src/autonomy-supervisor-cli.mjs list
node src/autonomy-supervisor-cli.mjs active
node src/autonomy-supervisor-cli.mjs events [limit]
node src/autonomy-supervisor-cli.mjs verify
```

The path comes from `ETERNYX_AUTONOMY_SUPERVISOR_PATH`. A priced mandate may be bound to the authoritative cost ledger with `--cost-ledger <path>` or `ETERNYX_AUTONOMY_COST_LEDGER`. The CLI never runs a cycle: an unattended cycle is driven by the supervisor against the durable scheduler, not by an operator at a terminal.

The read-only status console (`npm run autonomy:agent`) also reads this store when `ETERNYX_AUTONOMY_SUPERVISOR_PATH` is set, so one snapshot names the active mandate, its per-state counts and — for a priced mandate — the money left, plus `resumableMandates` (suspended mandates and the review hash a resume needs).

## Resuming a suspended mandate

A suspended mandate is resumed only by a reviewed decision, not a continuation of the approval:

- It needs the same typed confirmation bound to the manifest, spelled `RESUME <hash>`, plus a stated reason.
- It grants no new budget. Cycles and executions already spent are still spent, and the expiry is unchanged; a mandate that ran out of room is not resumed into more room.
- The number of resumes is bounded (three), derived from the event chain rather than stored.
- The supervisor does not decide whether a resume is *safe*. Whether an uncertain action would be re-run is a question for the component that holds both records; the resume path records the decision, it does not make it.

## What this does not close

- The work is still local and deterministic, and there is no replicated store. The mandate *arbitration* now runs across two host processes through a remote authority and a severed link (see [the mandate partition drill](mandate-partition.md)), and that authority authenticates each caller with a signed principal and signs every response for the caller to verify, but it is one process on one machine, the link is plaintext loopback with no TLS, the response key is symmetric, the supervisor store is shared rather than replicated, and the executor is injected. A mandate running on one machine is not a distributed workforce.
- A priced mandate needs the cost ledger to be bound to be authoritative. Without a binding the supervisor still counts its own spend and refuses to overspend, but the money trail lives in the supervisor's file rather than the shared ledger.
- The executor is injected. This module decides when to run and within what bounds, and says nothing about what the work does.
- The mandate's bounds are the only brake. There is no anomaly detection and no drift detection, and the supervisor itself does not decide an escalation: it suspends, and the host raises that suspension on the escalation surface.
- Resume is bounded and audited, but it does not itself decide whether the interrupted action is safe to re-run; that check belongs to the component holding both records.
- `LEVEL_LIMITS` remains the only source of parallelism limits, and the supervisor enforces them per cycle rather than across the whole mandate.
