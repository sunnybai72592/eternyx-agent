# Muse-class agent platform: architecture

Status: **milestones 1–4 of 7.** The platform loop, the plan contract, the
durable thread store, the executor seam, human-in-the-loop approvals with a
typed one-use resume, scoped profile plus episodic memory, and an
operator-registered connector registry are implemented, tested and covered by a
release gate. The model gateway, proactive triggers and console are named seams
with a sequence; the gateway has deterministic adapters but no provider call,
and no connector handler reaches the network. There is no credential and no
HTTP egress in this layer.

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
memory recall (seam) ................... scoped profile + relevant past episodes
   |                                     offered as context, never authority
   v
model gateway (seam) ................... propose({objective, expectation, tools, memory})
   |
   v
plan validation ........................ closed schema, terminal last step,
   |                                     no authority in the plan
   |                                     writes a `plan` turn with its digest
   v
executor (seam)
   |-- tool step ....................... registered tool -> verified receipt
   |-- approval step ................... pause; resume only on `APPROVE <id>`
   |-- integration step
   |     |-- registered read .......... connector handler -> verified receipt
   |     |-- registered write ......... runs only right after a granted approval
   |     |-- not registered ........... `waiting`, never `done`
   |-- denial .......................... `failed` with the denial code
   v
outcome / waiting / failed ............. written to the thread, then chain verified
   |
   v
episode (done / failed) ................ hash-chained, for the next recall
```

## Connectors

A plan may name only a capability string such as `calendar.create`. The
registry — built by the process that owns the connector, never by a plan —
decides what that string means. An operator supplies a manifest:

```
{ id, title, capabilities: [{ name, sideEffect, description, scopes }], handler }
```

- `name` is a namespaced capability (`app.action`), the only thing a plan can
  reference.
- `sideEffect` is `read` or `write`; it is the reviewed class of the action.
- `scopes` is the OAuth-like scope a real API would require. It is recorded in
  the catalog and the receipt, and **nothing requests a scope yet**; it is
  metadata for the transport slice, not a grant.
- `handler` is operator code and the only thing that acts.

Duplicate connector ids and duplicate capability names are refused rather than
overwritten, so "which connector answers `calendar.create`?" has exactly one
answer. Every execution returns a receipt with the same `taskId`/`tool`
(`capability`)/`outputHash` shape the loop already checks, plus `connector` and
`sideEffect` provenance. Because a connector side effect must not be re-run,
`verifyConnectorReceipt` re-hashes the recorded output and checks the receipt's
shape instead of replaying the call; the thread's hash chain is what protects
the record around it.

Two rules keep a model from turning a capability into authority it was not
given:

1. **A write runs only immediately after the approval that was granted.** When
   a thread resumes, the orchestrator carries the approved step id. A `write`
   integration at index `i` is allowed only when `steps[i - 1]` is an approval
   with that id. A write anywhere else fails with `WRITE_REQUIRES_APPROVAL`
   before the handler is called, so the planner cannot put a side effect behind
   a decoy approval or bury it after unrelated steps.
2. **A registered integration is an action, so the plan still needs a
   response.** A plan that ends in a registered integration is refused with
   `INTEGRATION_NEEDS_RESPONSE` before anything runs. A plan that ends in an
   *unregistered* integration keeps the milestone-1 behaviour: it ends in the
   honest `waiting` state and names the capability.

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

## Memory

Two records do personalization and they are deliberately different:

- **Profile** — current facts about the person (`timezone = Asia/Kolkata`).
  A fact can change, so it is a mutable value with a source and an update time.
  It is bounded (64 facts per scope).
- **Episodes** — what a run actually did. Each episode is append-only and
  hash-chained to its predecessor in the same scope, and `verify()` recomputes
  the chain from the stored bodies. It is bounded (512 episodes per scope) and
  refuses rather than silently pruning evidence.

`recall(scope, { objective })` returns the profile facts and the most relevant
episodes. Ranking is deterministic and lexical: the query and each episode are
projected onto stems and scored by overlap, with ties broken by recency and
then sequence. There is no embedding model and no provider call. The recalled
object is passed to the planner as `request.memory`; it is context only. The
plan is still validated, and the executor still decides what runs, so remembered
content cannot define a tool or widen a scope.

After a terminal run the orchestrator records an episode from the thread itself
(objective, outcome, status, the tools that actually ran, and the plan digest).
A memory write failure is appended as a `MEMORY_WRITE_FAILED` notice and does
not change the run's outcome; a recall failure fails the run with
`MEMORY_RECALL_FAILED`, because a planner that silently lost the user's context
would be lying about what it knew.

## Module map

| Layer | Module | Responsibility |
| --- | --- | --- |
| Plan contract | `src/muse/plan.mjs` | Validate the closed plan schema (tool, respond, integration, approval), reject unreachable or non-terminal plans, digest the validated plan. |
| Model seam | `src/muse/model-gateway.mjs` | Provider-neutral `propose(request)` contract, call budget, deterministic scripted and function adapters. No provider, no HTTP, no credential. |
| Conversation | `src/muse/thread-store.mjs` | Durable SQLite threads and turns, scope-bound to actor and tenant, contiguous sequence, compare-and-set status, hash chain with `verify()`. |
| Effect seam | `src/muse/executor.mjs` | Run validated tool steps through the governed local registry and registered integration steps through a connector registry; return a verified receipt; refuse anything unregistered. |
| Connectors | `src/muse/connectors.mjs` | Operator manifests (capability, side-effect class, scopes, handler), a registry that refuses duplicate ids and capabilities, and structurally verifiable receipts. No network, no credential. |
| Memory | `src/muse/memory.mjs` | Scope-bound profile facts and hash-chained episodes; deterministic lexical recall; episodes recorded after a terminal run. |
| Loop | `src/muse/orchestrator.mjs` | Intake, expectation contract, recall, plan, execute, approval pause/resume/reject, outcome, episode; dependency-injected so each seam can be replaced. |
| Facade | `src/muse/index.mjs` | Re-export the public surface. |
| Operator CLI | `src/muse-cli.mjs` | `npm run muse` runs one goal end to end and prints the thread. |

The layer reuses, rather than duplicates, `src/core.mjs` (deterministic tool
registry, receipt verification) and the governance modules behind it. The
connector registry is the integration seam: a real API is attached by supplying
a handler and manifest at construction, and the loop does not change. A later
gateway slice adds a provider adapter; that does not change the loop either.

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
5. **A missing integration is visible, never faked.** A plan can name a
   capability only if an operator registered it. A registered capability runs
   and leaves a receipt; an unregistered one ends the thread in `waiting` with
   the capability named. It never becomes `done` on a capability that is not
   registered, and a registered integration still needs a following response.
6. **Every transition is evidence.** Goal, expectation, plan, each tool receipt,
   each approval request and decision, the outcome and any failure are turns in
   one hash-chained thread. Reopening the store and calling `verify()`
   recomputes the chain from the stored bodies.
7. **Memory is context, not authority.** Profile facts and past episodes are
   offered to the planner as data. They cannot name a tool, grant a capability
   or change the plan schema, and an episode is written from the thread, not
   from what the planner says happened.
8. **A connector is registered by an operator, and a write is gated by the
   approval next to it.** A plan can reference a capability but cannot define,
   widen or reclassify one. A `write` capability runs only when the step
   immediately before it is the approval that was just granted; every other
   placement fails before the handler is called.

## Seams for the next slices

| Milestone | Seam | What it adds | What it must not do |
| --- | --- | --- | --- |
| 5 | proactive | Triggers (schedule, stale thread, event) that open a thread and re-engage. | Start an unattended side-effecting action without a reviewed mandate. |
| 6 | console | A local web surface for threads, plan cards, live progress, approvals, outcomes and evidence. | Become a public endpoint or expose a signing key. |
| 7 | gateway adapters | A provider-neutral HTTP adapter with streaming, a credential held by the operator, and the existing call/byte budgets. | Hardcode a provider, a URL or a key in the plan or the thread. |

Milestone 4 (connectors) is built as a registry and receipt seam. The remaining
connector work is a transport: a handler that performs the reviewed call under
the operator's credential and the existing egress rules. The registry does not
need to change to add it.

## What this does not close

- **No model is called.** The planner is a pinned script in the CLI and the
  tests. The gateway is a contract and deterministic adapters; it is not a
  provider integration, and it does not stream.
- **No real connector and no external effect.** An `integration` runs only a
  handler the operator supplied at construction. This slice ships no handler
  that reaches the network, holds no credential and requests no scope; the
  `scopes` in a manifest are metadata for a future transport. An unregistered
  capability stops at `waiting`. There is no calendar, mail, file, browser or
  payment action and no network egress at all.
- **Connector handlers are trusted operator code.** The registry bounds the
  input, output, side-effect class and placement, but it cannot sandbox a
  handler: an operator who registers one is running their own function in this
  process. Isolation is a transport/runtime concern for the next slice.
- **Approvals are an in-process API, not an operator channel.** There is no
  notification, no separate approver identity and no out-of-band delivery. The
  typed confirmation is checked in the same process that holds the store; a
  console and a delivery channel are later slices.
- **Memory is local, lexical and editable.** Recall is stem overlap, not an
  embedding or a model judgement, so a relevant episode worded with no shared
  stems ranks low. Episodes are hash-chained; profile facts are current values
  edited in place and are not chained, so a changed fact leaves no history.
  There is no consent screen, deletion workflow or retention policy.
- **No proactive trigger and no console.** The thread is durable and readable
  through the library and the CLI, not through a product surface.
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
npm test -- test/muse-plan.test.mjs test/muse-gateway.test.mjs test/muse-thread-store.test.mjs test/muse-connectors.test.mjs test/muse-memory.test.mjs test/muse-orchestrator.test.mjs
```

The first two runs end `done` with a verified receipt; the third ends `waiting`
and names `calendar.create`, which is the honest state until a connector is
registered. The approval pause, resume and deny paths, the scoped profile and
episodic recall, the memory-write-is-a-notice rule, and the connector rules
(unregistered waits, write needs the adjacent approval, terminal registered
integration needs a response) are exercised by the tests and the release gate.
