# Muse-class agent platform: architecture

Status: **milestones 1–7 of 7.** The platform loop, the plan contract, the
durable thread store, the executor seam, human-in-the-loop approvals with a
typed one-use resume, scoped profile plus episodic memory, an operator-
registered connector registry, proactive triggers, the local operator console
and the provider-neutral gateway adapter are implemented, tested and covered by
a release gate. The gateway adapter is provider-neutral and credential-neutral:
it names no provider, no URL and no key. No connector handler reaches the
network, and nothing in this repository calls a provider: the adapter performs
an HTTP request only when an operator supplies an endpoint and a credential,
and no credential ships here.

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
user goal  /  trigger (schedule, stale thread, event)
   |
   v
intake ................................. thread-store.openThread + orchestrator.start
   |                                     writes a `goal` turn
   |                                     a trigger also writes a `TRIGGER_ENGAGED` notice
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

## The console

A run nobody watched is a black box, so the platform has an operator surface:
`src/muse/console.mjs`, served by `npm run muse:console`.

It shows the scope's threads, and for one thread the plan card (the plan and
every turn in order), the progress of the run, the approval that is waiting
with the exact confirmation it needs, the outcome, and the evidence (the
receipt hashes and the state of the thread's hash chain). The page polls every
five seconds, so a run in progress is visible without a refresh key.

The surface keeps the same rules as the rest of the repository's local servers:

- it binds to loopback only, and any other bind address is refused;
- the `Host` header must be exactly `127.0.0.1:<port>`, so a name that
  resolves to the machine cannot borrow the page;
- a request carrying an `Origin` header is refused, and no CORS header is ever
  set;
- forwarding headers are refused, so a proxy cannot make it look local;
- a state change needs the per-process console token, which only the operator
  page carries — a page on another origin cannot read it and therefore cannot
  forge an approval;
- every value that reaches the page is escaped: a goal, a plan title or a tool
  output is data, never markup.

The console reads the same scope-bound store the library reads and calls the
same orchestrator methods, so it can do nothing the library does not already
allow. It exposes no signing key, no credential and no model configuration.

## Proactive triggers

A Muse-class agent re-engages on its own: a schedule is due, a thread has been
waiting too long, an event arrived. That is the most dangerous thing in the
platform, because a run nobody asked for can act.

`src/muse/triggers.mjs` owns three trigger kinds — `schedule` (an interval),
`stale` (a thread that has sat in a non-terminal status for too long) and
`event` (a named event the host emits) — and one rule:

> **An unattended run may never cause a side effect.**

It holds in two independent layers.

**Trigger level.** A trigger declares `mode: 'read'` or `mode: 'write'`. A
write trigger may not even open a thread unless an operator registered a
reviewed mandate for it: `registerMandate({ triggerId, id, grantedBy,
grantedAt, expiresAt })`. Without one the trigger is skipped with
`MANDATE_REQUIRED` and no thread is created; a mandate that is not yet valid
or has expired is skipped too, and the bucket is *not* consumed, so the
trigger fires as soon as a valid mandate exists. A trigger is operator
configuration: a plan cannot create one, change its mode or widen its
mandate.

**Step level.** The mandate is not what stops the side effect — the approval
gate is. A write capability still has to sit immediately after an approval that
a human granted with the typed confirmation `APPROVE <approvalId>`. An
unattended run holds no such grant, so a plan that writes without asking
fails with `WRITE_REQUIRES_APPROVAL` before the handler runs, and a plan that
asks first pauses the thread at the approval and waits for an operator to
resume it. Either way, nothing happens without a person.

The mandate here is a **local reviewer record, not the spine's signed grant**:
it is unsigned, in-process and lost on restart. Losing it is the safe
direction — a write trigger simply stops firing until an operator registers it
again.

Triggers are deterministic. A schedule trigger's thread id carries the time
bucket, an event trigger's carries the event and that trigger's own event
sequence, and a stale trigger's carries the stale thread id, so a trigger
cannot open the same thread twice, and a restart inside the same bucket does
not fork the history. Every engagement is written into the thread's own hash
chain as a `TRIGGER_ENGAGED` notice, so "who started this?" is evidence
rather than a log line.

## The model adapter

The gateway seam (`src/muse/model-gateway.mjs`) is provider-neutral: planning
is a request to a gateway, and the gateway is the only thing that talks to a
model. Milestone 7 adds the HTTP adapter that plugs into it
(`src/muse/gateway-adapter.mjs`).

The adapter knows how to make an HTTP request, read a streamed response, meter
it and hand the text back. It does not know any provider. The operator
supplies the endpoint, the credential and two pure functions:

```
buildRequest(request) -> { body, headers }   how this provider wants the
                                               planner request encoded
parsePlan(text) -> plan                       how this provider's streamed
                                               text becomes a plan
```

Four rules keep this from becoming a hardcoded integration:

1. **The endpoint is operator-supplied.** It must be `https:`; a plaintext
   endpoint is refused unless it is a loopback address, which is the rehearsal
   case. No provider name, URL or path is baked in.
2. **The credential is the operator's.** It is resolved at call time — it may
   be a function that reads a keyring — and is sent only to that endpoint. It
   never appears in a plan, a thread, a receipt or an error message.
3. **Everything the provider sends is untrusted.** The text goes through the
   operator's parser and the result is re-validated by the gateway against the
   closed plan schema, so a provider cannot smuggle in a step kind, a tool or
   an input.
4. **The response is metered.** Every chunk is counted against the gateway's
   byte budget and every decoded delta is streamed to the gateway's listener,
   so a run shows progress and is stopped before an unbounded response is
   read.

The gateway holds both budgets at once: a hard call budget (`maxCalls`) and a
byte budget (`maxBytes`). An attempt is counted even when the adapter throws,
and a byte overrun is refused with `MODEL_GATEWAY_BYTES_EXHAUSTED` before the
rest of the stream is read. The adapter also has its own response limit, so a
single oversized answer is refused even inside a generous budget.

The refusals and the adapter's own limits are listed in
[the model adapter document](muse-model-adapter.md).

## The model planner

A provider-neutral gateway still needs *something* to ask. The model planner
(`src/muse/model-planner.mjs`) is that something: it asks a `generate`-style
adapter for a plan in the Muse shape and normalises the answer.

It is deliberately thin. The model is told the tools that exist and the schema
of each input, so it is not inventing capability names, and the answer is
normalised into the closed step shapes:

- a code fence around the JSON is stripped;
- a step naming a tool this agent does not have is **dropped**, not repaired
  into something the model did not ask for;
- a reply is only valid as the last step, so the model's *last* reply is kept
  and moved to the end; a plan that ends in no reply at all gets one;
- repeated step ids are renumbered.

The normalised plan is validated against the closed schema before it leaves the
planner, and the gateway validates it again. Normalisation is not authority:
it cannot add a capability, widen a tool's input or turn an approval into
something else.

## The agent in the live preview

The platform loop is reachable from the product, not only from a library and a
CLI. `src/preview-muse.mjs` opens the durable Muse stores for the preview and
exposes the loop over the preview's HTTP routes:

```
POST /api/muse/goal      { objective }
POST /api/muse/approve   { threadId, approvalId, confirmation }
POST /api/muse/deny      { threadId, approvalId, confirmation }
GET  /api/muse/threads
GET  /api/muse/thread?id=<threadId>
```

Every route needs a signed-in account and obeys the same header, origin and
body rules as the rest of the preview. The agent is off unless a place to keep
its threads is named, and it needs a model to plan with; with neither it says
so rather than answering from anything else. The exact confirmation is checked
by the orchestrator, so the preview cannot supply an approval the loop would
not accept.

See [the preview agent document](muse-preview.md).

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
| Model seam | `src/muse/model-gateway.mjs` | Provider-neutral `propose(request)` contract, call budget, byte budget, streaming listener, deterministic scripted and function adapters. No provider, no HTTP, no credential. |
| Model adapter | `src/muse/gateway-adapter.mjs` | Operator-supplied HTTP adapter: HTTPS-only endpoint, credential resolved at call time, streamed response metered against the gateway budgets, provider text re-validated as a plan. |
| Model planner | `src/muse/model-planner.mjs` | Ask a `generate`-style adapter for a plan in the closed shape; normalise the answer (fences, unknown tools, misplaced replies, repeated ids) and validate it before it leaves the seam. |
| Conversation | `src/muse/thread-store.mjs` | Durable SQLite threads and turns, scope-bound to actor and tenant, contiguous sequence, compare-and-set status, hash chain with `verify()`. |
| Effect seam | `src/muse/executor.mjs` | Run validated tool steps through the governed local registry and registered integration steps through a connector registry; return a verified receipt; refuse anything unregistered. |
| Connectors | `src/muse/connectors.mjs` | Operator manifests (capability, side-effect class, scopes, handler), a registry that refuses duplicate ids and capabilities, and structurally verifiable receipts. No network, no credential. |
| Proactive | `src/muse/triggers.mjs` | Schedule, stale-thread and event triggers; an operator-registered mandate gate for write triggers; deterministic thread ids; the engagement recorded in the thread's chain. |
| Memory | `src/muse/memory.mjs` | Scope-bound profile facts and hash-chained episodes; deterministic lexical recall; episodes recorded after a terminal run. |
| Loop | `src/muse/orchestrator.mjs` | Intake, expectation contract, recall, plan, execute, approval pause/resume/reject, outcome, episode; dependency-injected so each seam can be replaced. |
| Facade | `src/muse/index.mjs` | Re-export the public surface. |
| Operator CLI | `src/muse-cli.mjs` | `npm run muse` runs one goal end to end and prints the thread. |
| Operator console | `src/muse/console.mjs` | Loopback-only HTTP surface: thread index, plan card, progress, pending approval, outcome and evidence; token-gated mutations; HTML escaping. |
| Local planner | `src/muse/local-planner.mjs` | Deterministic offline planner used by both CLIs; no provider call. |
| Console CLI | `src/muse-console-cli.mjs` | `npm run muse:console` serves the console on a loopback port with a per-process token. |
| Preview agent | `src/preview-muse.mjs` | The same loop behind the live preview: durable Muse stores for the preview, the preview's local model as plan author, goal, approve, refuse and thread reads over the preview's HTTP routes. |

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
9. **An unattended run cannot act.** A trigger that declares `mode: 'write'`
   needs an operator-registered mandate before it may open a thread, and the
   write capability inside it still needs a human's typed approval. A trigger
   is configuration: a plan cannot create one or widen it.
10. **The console is a local view, not an authority.** It binds to loopback,
    refuses a foreign `Host`, an `Origin` and forwarding headers, and requires
    a per-process token for every state change. It calls the same orchestrator
    methods the library calls, so it can do nothing the library does not
    already allow, and every value it renders is escaped data.
11. **A provider is reached only through the operator's own endpoint and
    credential.** The adapter names no provider, no URL and no key; it refuses
    a plaintext endpoint outside loopback, resolves the credential at call
    time, and never writes it into a plan, a thread or an error. What the
    provider returns is untrusted text and is re-validated against the closed
    plan schema before a step can run. The gateway's call and byte budgets
    bound the cost of a provider answer before the whole of it is read.

## Seams for the next slices

| Seam | What it adds | What it must not do |
| --- | --- | --- |
| Connector transport | A handler that performs the reviewed call under the operator's credential and the existing egress rules, attached to the connector registry rather than duplicated. | Carry a credential, widen a scope or reclassify a side effect. |
| Scheduler and delivery | Something that decides when to call the trigger engine, and a channel that tells a person a run happened while they were away. | Start an unattended run that causes a side effect. |
| Provider operations | Choosing a provider, holding its credential and mapping its answer onto the plan schema. | Put a provider name, a URL or a key in the plan or the thread. |

Milestone 4 (connectors) is built as a registry and receipt seam. The remaining
connector work is a transport: a handler that performs the reviewed call under
the operator's credential and the existing egress rules. The registry does not
need to change to add it.

Milestone 5 (proactive triggers) is built as a trigger engine. What it does
not have is a scheduler: the engine is called by the host, so something else
has to decide when to call it. That, the delivery channel for "your agent ran
while you were away", and the operator's view of a mandate are still open; the
console shows threads, not triggers or mandates.

Milestone 7 (the model adapter) is built as a provider-neutral adapter. What it
does not have is a provider: choosing one, holding its credential and mapping
its answer onto the plan schema is operator work, and the adapter names none
of them.

## What this does not close

- **No model is called.** The gateway adapter is the seam a provider plugs
  into, not a provider integration: it names no provider, no endpoint and no
  credential, and nothing in this repository calls one. The operator supplies
  the endpoint, the credential and the two functions that map their provider's
  request and answer; the mapping from a provider's streamed answer to a plan
  is theirs to write, and this slice ships no such mapping.
- **No real connector and no external effect.** An `integration` runs only a
  handler the operator supplied at construction. This slice ships no handler
  that reaches the network, holds no credential and requests no scope; the
  `scopes` in a manifest are metadata for a future transport. An unregistered
  capability stops at `waiting`. There is no calendar, mail, file, browser or
  payment action and no network egress at all.
- **The adapter is transport, not a client.** It can make one HTTP request to
  an operator-supplied HTTPS endpoint with one operator-supplied credential. It
  has no retry, no backoff, no circuit breaker, no provider-specific error
  mapping and no prompt template — the request body is whatever
  `buildRequest` returns. The credential is sent as one header with one
  scheme; a provider that wants a different scheme, a body-signed request or
  a rotating token needs a different adapter, not a change here.
- **Connector handlers are trusted operator code.** The registry bounds the
  input, output, side-effect class and placement, but it cannot sandbox a
  handler: an operator who registers one is running their own function in this
  process. Isolation is a transport/runtime concern for the next slice. The
  repository's declarative rehearsal connector (`src/connector-sdk.mjs`) and
  its loopback transport (`src/connector-transport.mjs`) are the two existing
  implementations a transport slice should attach here rather than duplicate.
- **The trigger engine has no scheduler and no durable state.** Nothing in this
  layer wakes it: the host calls `fire()` or `emit()`. Mandates live in memory
  and are lost on restart, so a write trigger stops firing until an operator
  registers one again — the safe direction, but it is not persistence. A
  schedule is a plain interval, not a cron expression or a timezone, and there
  is no catch-up run after downtime. The engine does not notify anybody that a
  run happened: the thread is the record, and a person has to look at it.
- **Approvals are an in-process API, not an operator channel.** There is no
  notification, no separate approver identity and no out-of-band delivery. The
  typed confirmation is checked in the same process that holds the store. The
  console offers a place to type it; it is not a delivery channel.
- **The console is a local loopback view.** It binds to `127.0.0.1` only, has
  no TLS, and its per-process token is a local convenience, not authentication:
  anything that can read the process's memory or the page's source holds it.
  There are no user accounts, no roles and no multi-tenant access control
  beyond the scope key already in the store. Progress is a five-second poll,
  not a live push (no SSE, no websocket), and the console holds no state of
  its own — it reads the store and calls the orchestrator, so it shows only
  what is already durable.
- **Memory is local, lexical and editable.** Recall is stem overlap, not an
  embedding or a model judgement, so a relevant episode worded with no shared
  stems ranks low. Episodes are hash-chained; profile facts are current values
  edited in place and are not chained, so a changed fact leaves no history.
  There is no consent screen, deletion workflow or retention policy.
- **The console is not the front door of the product.** It shows the threads in
  one scope. It does not list triggers, show a mandate, deliver a "your agent
  ran while you were away" notice, or let a user state a new goal — there is
  no intake form; a run is started from the library or the CLI.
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
npm run muse:console -- --db ./.muse/console.db --actor local --tenant local
npm test -- test/muse-plan.test.mjs test/muse-gateway.test.mjs test/muse-gateway-adapter.test.mjs test/muse-model-planner.test.mjs test/muse-thread-store.test.mjs test/muse-connectors.test.mjs test/muse-memory.test.mjs test/muse-triggers.test.mjs test/muse-console.test.mjs test/muse-local-planner.test.mjs test/muse-orchestrator.test.mjs test/preview-muse.test.mjs
```

The first two runs end `done` with a verified receipt; the third ends `waiting`
and names `calendar.create`, which is the honest state until a connector is
registered. The console command prints a loopback URL and a token; opening the
URL shows the threads and their plan cards, and the same token authorises an
approve, a deny or a run. The approval pause, resume and deny paths, the scoped
profile and episodic recall, the memory-write-is-a-notice rule, the connector
rules (unregistered waits, write needs the adjacent approval, terminal
registered integration needs a response), the trigger rules (a write trigger
needs a mandate, an unattended run cannot cause a side effect) and the console
rules (loopback only, token-gated mutations, escaped output) are exercised by
the tests and the release gate.
