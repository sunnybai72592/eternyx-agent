# The escalation surface

Phase AF asks what happens when an autonomous system meets something it cannot resolve by continuing.

The supervisor already answers that question in the only safe way it can: it suspends. The ledger already refuses a stale fence and holds an unsettled action open forever. Both of them do the right thing quietly.

Quiet is the problem. An operator opens the console and sees an idle machine. The system is safe and useless at the same time, and worse, the operator cannot tell the difference between "nothing to do" and "stopped and waiting for a decision it will never make on its own".

So the suspension needs a surface.

## What it is

`src/escalation-surface.mjs` is a durable queue of escalations. Every event that leaves the mandate raises one:

| Reason | Raised when |
| --- | --- |
| `TOOL_NOT_AUTHORIZED` | a cycle wanted a tool the mandate does not authorize |
| `AMBIGUOUS_INTERRUPTION` | an action was interrupted and its outcome is unknown |
| `WORK_DEAD_LETTERED` | a work item died |
| `WORK_NOT_SETTLED` | a work item did not reach a settled state |
| `CYCLE_BUDGET_EXHAUSTED` | the mandate ran out of cycles |
| `EXECUTION_BUDGET_EXHAUSTED` | the mandate ran out of executions |
| `MANDATE_EXPIRED` | the mandate's wall-clock bound elapsed |
| `LEASE_LOST` | a newer fence took the slot away from this host |
| `ACTION_UNCERTAIN` | the ledger holds an action that may or may not have taken effect |
| `DELIVERY_FAILED` | a delivery could not be made and the escalation has to say so |
| `SERVICE_LEVEL_BREACHED` | the failure watch measured an objective outside its target |
| `SUBSYSTEM_SILENT` | the failure watch found a configured subsystem that stopped reporting |

The last two are the failure watch's reasons, and they are here because a
page is an escalation and not a message. `src/failure-watch-escalation.mjs`
is the route that raises them, and the surface keeps owning the queue, the
dedupe, the attempt budget, the chain and the screening of the evidence.

`src/mandate-escalation.mjs` is the bridge that reads the states the supervisor and the ledger already produce and raises the matching escalation. It maps only the reasons above; a reason it does not recognise is refused with `UNKNOWN_SUPERVISOR_REASON` rather than invented, and ordinary progress raises nothing at all. A queue that carries progress becomes noise, and a queue that carries noise gets ignored.

## The rules

### Only a human closes one

This has to be mechanical, not a naming convention. So a decision requires an **operator key**: a secret the surface was configured with and the automation was not. The key is never written to the database, the chain or the event detail — only its digest is held, in memory, and the comparison is length-independent.

The supervisor and the ledger bridge hold no key at all. They can raise an escalation and they cannot close one. That is the difference between "the code does not call it" and "the code cannot call it".

A wrong key is refused with `ESCALATION_OPERATOR_KEY_INVALID`. A surface opened with no key at all refuses every decision with `ESCALATION_OPERATOR_KEY_REQUIRED`. An escalation can be resolved once and only once.

### A failed delivery is not a resolution

If the channel is down, the escalation stays open and is retried with a backoff. When the attempt budget is spent it becomes `undeliverable` — and it is still open, still visible in `pending()`, and still needs a human.

It is never dropped and never marked done. `delivered` means the transport accepted it; `resolved` means a person decided. Those are different events and the queue keeps them apart.

### One event raises one escalation

The queue is keyed on the mandate, the reason and the subject. A repeated failure increments an `occurrences` counter on the existing escalation and is recorded as `escalation.repeated`, so the operator sees frequency instead of volume.

### Evidence is quarantined, not sanitised

Evidence may carry text the world wrote — a tool output, a page body, an error message. Every record is inspected before it enters an escalation body. A record that fails inspection is **withheld entirely**: the body carries the reason and the digest of the exact bytes, and not the bytes, not even a summary of them.

The content may be a string or a plain object. An object is what a machine-built page needs — the objective, the cause and the trace — and it is inspected as the exact bytes it serialises to, so the screening is the same screening and the digest is the digest of what was inspected.

An escalation is read by a human and may later be shown to a model, so a channel into it is a channel into authority.

### The chain is the record

Every raise, repeat, delivery, delivery failure, acknowledgement and human decision is a hash-chained entry. `verify()` recomputes the chain and fails closed at the first break.

## Using it

```
npm run accept:escalation
node src/escalation-acceptance-cli.mjs run
node src/escalation-acceptance-cli.mjs catalog
```

## Evidence

- `src/escalation-acceptance.mjs` — 15 stages, all passing. It proves: the machine cannot close an escalation; a human decision closes it and the decision is on the chain; the key never appears in the chain; acknowledgement is also a human act; a failed delivery keeps the escalation open and ends at `undeliverable`; hostile evidence is withheld and the bytes do not leak; a real supervisor suspension reaches the surface through the bridge; an unsettled ledger action raises a critical escalation and is still not retried.
- `test/escalation-surface.test.mjs` — 21 tests, all passing.
- Release gate leg `a-mandate-leaving-its-mandate-escalates-and-only-a-human-can-close-it`.

## What this does not close

- **The default transport contacts nobody.** The transport is a local outbox, so the surface reports `channelContacted: false` and `externalChannelUsed: false`, and the acceptance asserts both. A real transport now exists in `src/channel-delivery.mjs` and is exercised on purpose; the mode cannot be misreported, because the surface refuses to open a local rehearsal with a transport that reaches another network and refuses to open an external candidate without one. See `docs/channel-delivery.md` for what that path does and does not close.
- **The operator identity is a label.** The key proves that *a* holder of the secret decided, not who they were. There is no per-operator identity, no signing, no attribution beyond the `by` string the caller supplies.
- **The channel is still a fixture in production.** The surface is transport-agnostic and that is deliberate, but the exercised transport is an echo endpoint and not a chat, email or webhook provider; a delivered message is a message a channel accepted and not a message a human read.
- **The escalation does not resume anything.** A resolved escalation is a recorded human decision; what the mandate does next is the caller's problem, and no automatic resumption exists.
- **No model was called** (`modelCalls: 0`) and **no evidence was rendered to a model** (`evidenceRenderedToModel: false`).
- **No hosted candidate was run** (`hostedVerified: false`). This is a local rehearsal against a SQLite file.
- **The bridge is narrow on purpose.** It covers supervisor suspensions, ledger actions and lease loss. It does not yet watch the supervisor's budget exhaustion paths in production wiring — those reasons are mapped and tested at the bridge level, but no running service is connected to the surface.
