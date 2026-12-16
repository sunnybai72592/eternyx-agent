# Muse-class agent platform: architecture

Status: **milestones 1–2 of 7.** The platform loop, the plan contract, the
durable thread store, the executor seam and human-in-the-loop approvals with a
typed one-use resume are implemented, tested and covered by a release gate. The
model gateway, connectors, memory, proactive triggers and console are named
seams with a sequence; none of them is claimed as built. There is no provider
call, no credential and no network in this layer.

Muse is Meta's agentic assistant: a user states a goal in a conversation, the
assistant plans and executes it across tools and apps, reports progress, asks
before sensitive actions, and ends with a definitive result. This document
describes the architecture for that product shape on top of the existing
governance spine. It is a product architecture, not a claim of parity with a
proprietary model.

## Why a new layer, not a rewrite

The repository already owns the part most agent products never build: a signed
principal, a validated mission contract, an independent cost ledger, single-use
approvals, tamper-evident audit chains and a governed executor. What it did not
have was one product-shaped loop that turns a user's stated goal into a thread,
a plan, executed steps and a definitive outcome.

This layer adds the loop and keeps the spine intact. The planner is untrusted
model output. The executor is the only thing that acts. Every transition is
appended to a hash-chained thread. Nothing in the plan can name a capability,
limit or credential that the operator did not already register.

## The loop

```
user goal
   |
   v
intake ................................. thread-store.openThread + orchestrator.start
   |                                     writes a `goal` turn
   v
expectation contract ................... deterministic, written *before* the plan
   |                                     attempt / done / ask / boundaries
   v
model gateway (seam) ................... propose({objective, expectation, tools})
   |
   v
plan validation ........................ closed schema, terminal last step,
   |                                     no authority in the plan
   |                                     writes a `plan` turn with its digest
   v
executor (seam)
   |-- tool step ....................... registered tool -> verified receipt
   |-- approval step ................... pause; resume only on `APPROVE <id>`
   |-- integration step ................ not registered -> `waiting`, never `done`
   |-- denial .......................... `failed` with the denial code
   v
outcome / waiting / failed ............. written to the thread, then chain verified
```

## Approvals

An `approval` step pauses the thread before the next sensitive step runs. The
notice records the step, the question, the risk and two values derived from the
run itself:

- `planDigest` — the digest of the validated plan that is being resumed.
- `approvalId` — `sha256(planDigest + "\n" + stepId)`.

Resuming requires the exact typed confirmation `APPROVE <approvalId>`.
Refusing requires `DENY <approvalId>`. The confirmation is checked before the
thread moves; a wrong id, a wrong word, a stale approval from an earlier step or
a replayed approval is refused. The waiting thread is claimed by one atomic
compare-and-set transition, so two racing resumes cannot both win. The decision
is written to the thread and the chain is still verifiable afterwards.

This is the same shape as the existing `APPROVE <hash>` / `RESUME <hash>`
confirmations elsewhere in the repository, applied to the product loop.

## Module map

| Layer | Module | Responsibility |
| --- | --- | --- |
| Plan contract | `src/muse/plan.mjs` | Validate the closed plan schema (tool, respond, integration, approval), reject unreachable or non-terminal plans, digest the validated plan. |
| Model seam | `src/muse/model-gateway.mjs` | Provider-neutral `propose(request)` contract, call budget, deterministic scripted and function adapters. No provider, no HTTP, no credential. |
| Conversation | `src/muse/thread-store.mjs` | Durable SQLite threads and turns, scope-bound to actor and tenant, contiguous sequence, compare-and-set status, hash chain with `verify()`. |
| Effect seam | `src/muse/executor.mjs` | Run validated steps through the governed local tool registry and return a verified receipt; refuse anything unregistered. |
| Loop | `src/muse/orchestrator.mjs` | Intake, expectation contract, plan, execute, approval pause/resume/reject, outcome; dependency-injected so each seam can be replaced. |
| Facade | `src/muse/index.mjs` | Re-export the public surface. |
| Operator CLI | `src/muse-cli.mjs` | `npm run muse` runs one goal end to end and prints the thread. |

The layer reuses, rather than duplicates, `src/core.mjs` (deterministic tool
registry, receipt verification) and the governance modules behind it. A later
connector slice registers effects in the executor; a later gateway slice adds a
provider adapter. Neither changes the loop.

## Invariants

1. **The expectation contract comes first.** What will be attempted, what
   "done" means, and what will be asked are written to the thread before the
   plan exists, so the user's boundaries are on record before the planner acts.
2. **The plan is data.** It is validated against a closed schema before any
   step runs, and recorded with a digest. A plan can name only a step kind and
   a registered capability; it cannot carry an authority, a limit or a
   credential.
3. **A step succeeds only on a verified receipt.** The orchestrator never reads
   a success claim from the plan. A receipt that names the wrong step or tool is
   a refusal (`RECEIPT_MISMATCH`).
4. **An approval is one-use and bound to one step of one plan.** The typed
   confirmation is derived from the plan digest and the step id, not from a
   guessable ticket, and the waiting thread is claimed atomically.
5. **A missing integration is visible, never faked.** An `integration` step
   ends the thread in `waiting` with the capability named. It never becomes
   `done`.
6. **Every transition is evidence.** Goal, expectation, plan, each tool receipt,
   each approval request and decision, the outcome and any failure are turns in
   one hash-chained thread. Reopening the store and calling `verify()`
   recomputes the chain from the stored bodies.

## Seams for the next slices

| Milestone | Seam | What it adds | What it must not do |
| --- | --- | --- | --- |
| 3 | memory | A scoped profile and episodic recall that can be offered to the planner as context. | Let remembered content define a tool or widen scope. |
| 4 | connectors | A manifest per app: name, capabilities, scopes, side-effect class; the executor runs registered connectors behind the existing egress and idempotency rules. | Allow a model-authored plan to register a connector. |
| 5 | proactive | Triggers (schedule, stale thread, event) that open a thread and re-engage. | Start an unattended side-effecting action without a reviewed mandate. |
| 6 | console | A local web surface for threads, plan cards, live progress, approvals, outcomes and evidence. | Become a public endpoint or expose a signing key. |
| 7 | gateway adapters | A provider-neutral HTTP adapter with streaming, a credential held by the operator, and the existing call/byte budgets. | Hardcode a provider, a URL or a key in the plan or the thread. |

## What this does not close

- **No model is called.** The planner is a pinned script in the CLI and the
  tests. The gateway is a contract and deterministic adapters; it is not a
  provider integration, and it does not stream.
- **No connector and no external effect.** `integration` steps stop at
  `waiting`. There is no calendar, mail, file, browser or payment action in this
  layer, and no network egress at all.
- **Approvals are an in-process API, not an operator channel.** There is no
  notification, no separate approver identity and no out-of-band delivery. The
  typed confirmation is checked in the same process that holds the store; a
  console and a delivery channel are later slices.
- **No memory, no proactive trigger and no console.** The thread is durable and
  readable through the library and the CLI, not through a product surface.
- **One process, one local file.** The thread store is plaintext SQLite on
  loopback. It is not a hosted, replicated or encrypted conversation store, and
  tenant separation is a record key inside one file.
- **The expectation contract is generic.** It is deterministic and honest, but
  it is not yet tailored per goal by a planner, and "done" is a process
  definition, not a domain-specific one.

## Run it

```sh
npm run muse
npm run muse -- --goal 'Measure the text "red blue"' --thread demo-1
npm run muse -- --goal 'book a slot tomorrow' --integration calendar.create --thread book-1
npm test -- test/muse-plan.test.mjs test/muse-gateway.test.mjs test/muse-thread-store.test.mjs test/muse-orchestrator.test.mjs
```

The first two runs end `done` with a verified receipt; the third ends `waiting`
and names `calendar.create`, which is the honest state until milestone 4. The
approval pause, resume and deny paths are exercised by the orchestrator tests
and the release gate.
