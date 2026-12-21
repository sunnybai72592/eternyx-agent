# ETERNYX Agent — local autonomous mission platform

A standalone, local-first agent runtime built around a governance spine: a signed principal, a validated mission contract, an independent cost ledger, a single-use approval and a tamper-evident audit chain. The repository contains **216 runtime modules**, **182 test files (1476 tests, 11 skipped)** and **154 design documents**.

This is **trusted, single-user, local code**. It runs on loopback, stores state in plaintext SQLite outside the repository, and has no hosted deployment, no public egress and no paid provider. Do not expose it as an API or point it at untrusted files without further isolation.

## Run locally

Node.js 22.13+ (latest 22.x patch recommended) and npm required. No third-party runtime dependencies.

```sh
npm ci --ignore-scripts
npm test          # 1476 tests
npm run demo      # two-tool deterministic mission
npm start -- examples/mission.json
npm run web       # local Mission Control on http://127.0.0.1:4173
```

Feature areas are opt-in and default-locked. Enabling one usually means setting a private SQLite path outside the repository (`ETERNYX_QUEUE_PATH`, `ETERNYX_MEMORY_PATH`, `ETERNYX_UNIFIED_QUEUE_PATH`, `ETERNYX_RUNTIME_QUEUE_PATH`, `ETERNYX_SPECIALIST_PATH`, …) and starting the matching CLI. The parent directory must exist and be private.

## What is actually implemented

### Governance spine (the durable core)

| Subsystem | Module | Guarantee |
| --- | --- | --- |
| Principal authority | `src/principal.mjs` | HMAC-SHA256 signed, expiring principals with role-bound capability sets and L0–L5 limits. A higher level never widens the capability set. |
| Mission contract | `src/mission-protocol.mjs` | Validated blueprint mission contract; the only artifact that states an intent to be authorized. |
| Cost ledger | `src/cost-ledger.mjs` | Integer micro-USD budget whose ceiling is set once and can never be raised. |
| Audit chain | `src/audit-chain.mjs` | Append-only, hash-chained, signed record of authorization, settlement, completion and failure. |
| Sentinel | `src/sentinel.mjs` | One-time, scoped, expiring grants. |
| Governed runtime | `src/governed-runtime.mjs` | Composes the above in a fixed order so no step can widen the next. |

No module reads a limit, capability or identity from model output. See [architecture](docs/architecture.md), [principal authority](docs/principal-authority.md), [mission protocol](docs/mission-protocol.md), [audit chain](docs/audit-chain.md), [governed runtime](docs/governed-runtime.md) and `SECURITY.md`.

### Autonomy and workforce

- **Delegation runtime (L3)** — `src/autonomy-runtime.mjs` runs real worker threads under a reviewed, hashed plan with a reserved budget; the parent re-verifies every worker receipt. Workers receive only a reviewed task list: no filesystem, no network, no credentials, no authority. See [autonomy runtime](docs/autonomy-runtime.md).
- **Persistent objective queue** — `src/objective-queue.mjs`: durable SQLite queue with priority claims, durable exact approvals, real fixed workers, interruption recovery and a cancellation ledger that distinguishes `requested`, `acknowledged` and `abandoned`. See [objective queue](docs/objective-queue.md).
- **Unified mission queue and scheduling** — one opt-in queue for native and conditional missions with FIFO / earliest-deadline / smallest-workload ordering, admission limits, scope-bound schedule digests and exact reviewed dispatch. See [unified queue](docs/unified-mission-queue.md) and [unified scheduling](docs/unified-mission-scheduling.md).
- **Durable per-feature engines** — durable dataflow, durable knowledge missions, durable specialist missions, durable conditional verification, durable connector and durable execution supervision. Each is durable on its own terms; there is no single scheduler with leases, retries and restart recovery across them.
- **Workforce and parallel graph** — bounded local coordinator with priority queues, plus fixed local worker threads executing reviewed dependency graphs. See [workforce](docs/workforce.md) and [parallel graph](docs/parallel-graph.md).
- **Supervisor** — `src/objective-supervisor.mjs` runs a reviewed graph in a separate OS worker process with durable per-task checkpoints, crash-to-interrupted and reviewed resume.

### Cognition

Cognitive decision memory, unified cognitive strategy review, causal reasoning, counterfactual intelligence, knowledge missions and synthesis, adaptive hypotheses, media/vision/speech/OCR inspection, sealed cognitive evidence delivery (AES-256-GCM), and a cognitive console. All are default-locked, scope-bound, one-use-approved and offline. See [cognitive console](docs/cognitive-console.md), [cognitive memory](docs/cognitive-memory.md), [unified cognitive strategy](docs/unified-cognitive-strategy.md) and [sealed cognitive evidence](docs/sealed-cognitive-evidence.md).

### Execution and capability

- **Governed local execution** — `src/execution-runtime.mjs` runs operator-registered programs under the same principal, ledger and audit chain, with an argument vector instead of a shell, a constructed environment, an anchored sandbox root, byte and time ceilings and process-group termination.
- **Connector transport** — `src/connector-transport.mjs` performs real outbound calls to operator-registered loopback origins under a verified principal, with reviewed writes, derived idempotency keys and bounded responses.
- **Browser render runtime and specialist browser** — offline rendering and evidence extraction, not general web automation.
- **Tools** — five deterministic local tools (`text.stats`, `math.sum`, `math.summary`, `text.find`, `data.columnTotals`).

### Model access

The only reachable model is a **local Ollama server on IPv4 loopback**, sending one prompt and receiving JSON. `src/model-router.mjs` routes by purpose with per-provider call, concurrency and byte budgets. Plans are proposals that require human review before anything runs. See [awakening](docs/awakening.md).

### Tool-calling agent loop

The model may **propose** a tool call; the runtime decides whether it happens. `src/model-protocol.mjs` defines a provider-neutral envelope, `src/ollama-transport.mjs` and `src/openai-compatible-transport.mjs` carry it, `src/agent-authorization.mjs` turns each proposal into a one-use sentinel grant, and `src/agent-loop.mjs` runs propose → validate → authorize → execute → verify. Model output is untrusted data: it can never define a tool, widen its scope or decide that a call succeeded. The five deterministic local tools are the only things it can reach. See [model protocol](docs/model-protocol.md). To run a multi-step objective unattended, a reviewed agent policy replaces the per-call approval with one approved budget while each call still consumes its own grant; see [agent policy](docs/agent-policy.md).

With an enabled local model configured, the agent CLI can check an exact numerical or text objective end to end:

```sh
npm run agent -- --verify --json 'Total columns [[3,1],[2,6]]'
```

Numerical requests support sums, summaries, column totals, and a sum or summary of verified column totals. Text requests accept JSON literals:

| Request | Verified output |
| --- | --- |
| `Measure text "red blue"` | `{"characters":8,"words":2,"lines":1}` |
| `Count occurrences ["red","red redwood RED"]` | `{"count":2}` |

For occurrence counts, the first string is the literal query and the second is the source text. Matches are case-sensitive and non-overlapping. The entire objective is limited to 2,000 UTF-16 code units. The agent checks the exact input before authorizing a tool and checks its receipt and final compact JSON answer before marking the objective verified.

### Muse-class agent platform (foundation)

A product-shaped loop on top of the spine: a user states a goal, the goal becomes a durable thread with an expectation contract, a validated plan runs step by step, and the thread ends in a verified outcome, an explicit `waiting` state naming a missing integration or pending approval, or a failure code. Reaching the end of the plan is not success: one authoritative check decides the outcome from the user's own words and re-verified receipts, and reports a verdict beside the lifecycle status — `answered`, `verified`, `partial`, `waiting`, `blocked` or `failed` — so a reply that asserts a result nobody computed, a sum run on the wrong inputs, a draft that was never saved or a deletion that only an approval claimed can never be presented as a success. An approval step pauses the thread and resumes only on a typed, one-use confirmation bound to one step of one plan. A scoped profile and hash-chained episodes are offered to the planner as context and recorded after each terminal run; memory is context, never authority. Planning is a pluggable model gateway and execution is a pluggable executor: local tools plus connector capabilities an operator registered from a manifest. A manifest declares each capability's side-effect class, and a write runs only immediately after the approval that was just granted; an unregistered capability stays `waiting`, and the planner cannot register a connector or widen the set. Schedule, stale-thread and event triggers re-engage the same loop, and an unattended run may never cause a side effect: a write trigger needs an operator-registered mandate, and the write inside it still needs a human's typed approval. No connector handler in this layer reaches the network. The planner can propose but cannot define a tool, widen scope or declare success. `npm run muse` runs the deterministic local demo and `npm run muse:console` serves the operator console on a loopback port with a per-process token: the thread list, the plan card, the progress of a run, the approval that is waiting with the exact confirmation it needs, the outcome and the hash-chain evidence. The console binds to loopback only, refuses a foreign `Host`, an `Origin` and forwarding headers, requires the token for every state change and escapes everything it renders. The model gateway now has a provider-neutral HTTP adapter: the operator supplies the endpoint, the credential and the two functions that map their provider's request and answer; the adapter refuses a plaintext endpoint outside loopback, resolves the credential at call time, streams the response through the gateway's call and byte budgets, and the provider's text is re-validated against the closed plan schema before a step can run. The loop is now reachable from the live preview: a model planner asks a `generate`-style adapter for a plan in the closed shape and normalises the answer (a step naming a tool this agent does not have is dropped, not repaired into something the model did not ask for), and the preview exposes the agent over `POST /api/muse/goal`, `POST /api/muse/approve`, `POST /api/muse/deny` and two read routes, behind a signed-in account, with the same typed one-use confirmation and the same verified receipts. The preview's conversation is drawn after the assistant it is modelled on: it opens with the agent's own greeting turn — portrait on the edge of the bubble, no onboarding card — the agent wears a portrait over its grey bubble and the person's turn is a peach bubble, with a disabled microphone and no call or invite buttons it cannot honour. See [Muse architecture](docs/muse-architecture.md) and [Muse in the live preview](docs/muse-preview.md). A provider choice and its credential, a network connector transport, a scheduler and a delivery channel are the named next slices and are not claimed.

### The live preview

`npm run preview:live` serves the product for real on port 4000. Its surface is laid out as a conversation: a narrow rail of sections (Chats, Missions, Memory, Profile), the agent's turns on the left and the person's on the right, the plan and the verified evidence inline in the turn they belong to, a pill composer with an **Agent** mode (a goal, planned and run with a typed one-use approval) and an **Ask** mode (words only), a drawer of the agent's earlier threads, and a JSON export of the conversation. Controls this preview cannot honour are absent rather than broken: there is no **Call**, no **Invite** and no microphone, because a button that opens nothing is a lie. The reviewed mission path, the durable per-account ledger, the memory store and the account lifecycle sit behind the rail, unchanged. See [the live preview runtime](docs/preview-runtime.md).

### Intelligence OS, engineering, enterprise and commerce

Reviewed local dispatch across six analytical capabilities; a virtual engineering workspace with reviewed proposed edits; offline enterprise/inventory/margin review; seller settlement reconciliation; local lexical discovery with exact-quotation validation; a signed offline Universe status bridge; and a default-locked "Intelligent Operating System" kernel. None of these connect to a live external system.

### Release Detective

Compares two exact commit SHAs and reports changed files, push workflow runs and deployment records from GitHub's read-only API. Unauthenticated public lookups by default; an opt-in fine-grained read-only token scoped to exactly one private repository. The token is sent only to fixed GitHub API routes with redirects denied and never reaches the browser. Note that the token path runs on a loopback server whose own documentation says never to expose it. See [Release Detective](docs/release-detective.md).

### Hosted, database and staging

A dormant private PostgreSQL schema with generated Supabase migrations, rollback and a rehearsal on disposable PostgreSQL; private lifecycle, completion and account candidates; an opt-in server-only Auth identity gateway and session controller; Cloudflare static preview preparation; private staging rehearsal and release bundles. **No hosted project has been migrated and no API grant is enabled.**

## Known gaps toward a multitasking agent

Four gaps stand between this repository and a fully functional multitasking agent. Three are already scaffolded.

1. **The model is one-shot.** Closed. The model can now propose tool calls and the runtime executes them under a one-use grant; see [model protocol](docs/model-protocol.md). The Muse gateway now streams and holds a call and a byte budget through a provider-neutral HTTP adapter. What is still missing is a provider choice, a credential and the mapping from that provider's answer onto the plan schema — all operator work this repository does not do.
2. **Workers die with the parent.** Parallel graph execution and priority queues run in worker threads owned by one process. Durable engines exist per feature, but there is no single scheduler with leases, retries and restart recovery that the agent runs on.
3. **There is nothing to multitask over yet.** A delegated worker receives a reviewed task list and no filesystem, no network and no credentials. The execution runtime that could grant real capability is well built, but only operator-registered programs use it; the browser and connector pieces are candidates.
4. **It still asks permission every step.** Partly closed. A reviewed agent policy replaces the per-call click with one approved budget (objective, tools, call count, duration window) while every call still consumes its own one-use grant; the budget can be kept in a durable, hash-chained store so a restart does not reset it, and a durable run journal lets a crashed unattended run resume from its last completed turn without re-spending the budget on work it already did, and one read-only command reports the open budget, resumable runs, active and resumable mandates, and spend. The continuous supervisor takes the next step: a mandate reviews the bounds once and then runs unattended, and it now carries a money bound beside its execution bound — a priced mandate reserves its ceiling in the authoritative cost ledger at approval, is charged per settled execution, and completes rather than overspends. A suspended mandate is put back into unattended operation only by a typed, reasoned, bounded resume. Cross-host arbitration is now exercised over a real link: two host processes reach a remote mandate authority through separate proxies, one link is cut, the cut-off host loses its slot to a higher fence and is refused after restore, and the same action cannot be reserved twice across hosts (`npm run autonomy:partition`). Every caller to that authority is a signed principal, so a host id is a verified subject and not a supplied label; a caller with no token, another host's token or a role without the execution capability is refused. The authority also signs every response over a fresh nonce and the host verifies it, so an impostor server is refused; the link is still plaintext loopback with no TLS and the response key is symmetric. See [agent policy](docs/agent-policy.md), [continuous autonomy](docs/continuous-autonomy.md) and [the mandate partition drill](docs/mandate-partition.md). What remains is a hosted, replicated authority and TLS with asymmetric endpoint authentication.

The governance spine is the part most agent projects never build, and it is already done.

## Security posture in one paragraph

Signing keys are distributed by hand, with no rotation and no revocation list beyond expiry. SQLite stores are plaintext with no independent trust anchor. Tenant isolation is record keying inside one file rather than separate databases. L4 and L5 run as unattended scheduling only on a local single-host scheduler, under a reviewed mandate whose money and execution bounds are both enforced. There is no terminal or video runtime, no semantic memory, no public egress with credentials and no inter-part dependency scheduling in delegation. The `Articles I–XVIII` mapping and the exact limits of these guarantees are recorded in `SECURITY.md`.

## Documentation map

Every subsystem has a design document under `docs/`. Start with:

- [architecture](docs/architecture.md) — the engineering contract and capability boundaries
- [blueprint status](docs/blueprint-status.md) — phase-by-phase review of what is demonstrated versus what remains
- [operations](docs/operations.md) — the local Mission Control workspace
- [local web](docs/local-web.md) — the loopback web app
- [release evidence](docs/release-evidence.md) — the release gate legs
- [Muse architecture](docs/muse-architecture.md) — the Muse-class platform loop and its integration seams
- [Muse model adapter](docs/muse-model-adapter.md) — the provider-neutral HTTP adapter and its budgets
- [Muse in the live preview](docs/muse-preview.md) — the agent behind the preview's routes and its rules
- [Muse outcome check](docs/muse-outcome.md) — the one check that decides whether a goal was achieved
- [Muse scope](docs/muse-scope.md) — the goal's own words, and the gate in front of every side effect
- [Live preview runtime](docs/preview-runtime.md) — the preview's routes, its accounts and its conversation surface
- [Browser on this host](docs/browser-binary.md) — how the Chromium on the machine is found, and why a missing one is a refusal
- [Identity](docs/identity.md) — accounts, sessions and password resets on a real database
- [Mission plane](docs/mission-plane.md) — the hosted thread, evidence, cost and audit record, and the drill that reads it back from a second host
- [Privilege hardening](docs/privilege-hardening.md) — the effective-privilege audit over every Agent schema, and the forward migration that clears a legacy leak
- [Hosted recovery](docs/hosted-recovery.md) — the execution plane, and the drill that kills a host and lets another one finish the mission
- [Hosted personal memory](docs/hosted-memory.md) — the memory plane, and the drill where a second process reads back what the first one wrote
- [Hosted cost ledger](docs/hosted-ledger.md) — the money plane, and the drill where the ledger reconciles with the mission's own charges
- [Unified mission lifecycle](docs/hosted-lifecycle.md) — the one status a mission has, derived from the records, and the drill where every host agrees on it
- [Reliable hosted execution and supervision](docs/hosted-supervision.md) — the supervision plane, and the drill where a killed worker is noticed and the work is not done twice
- [Hosted plane recovery and rollback](docs/hosted-plane-recovery.md) — the whole mission across every plane, restored and compared row by row, and the published rollback rehearsed
- [Hosted model plane](docs/hosted-model-provider.md) — a goal planned by a provider on another network, the plan checked by the same closed schema, the credential truth named, a cached answer refused rather than reported as a fresh call, and P4 recorded as a BLOCKED milestone with its verification snapshot and reopening criteria
- [Secrets and transport](docs/secrets-and-transport.md) — the credential scan over the tracked files, the build context, the published artifact and the live logs, the named plaintext refusals, the foreign `Host` refusal, and the identity half of P5 named rather than claimed
- [Observability drill](docs/observability-drill.md) — the model provider and the database broken in turn, the alert that fired, the trace that named the cause, and the silence that became a page anyway
- [Failure watch escalation](docs/failure-watch-escalation.md) — the page raised on the real escalation surface, the evidence screened before it entered the body, and the delivery failure that is not a resolution
- [Deployment readiness](docs/deployment-readiness.md) — the production gates, the three closed so far and the ones still open
- [Personal Intelligence OS progress](docs/personal-intelligence-os-progress.md) — the seven-phase roadmap, its acceptance criteria and the evidence so far

`docs/` also holds the unattended-systems notes for the cognition, autonomy and commercial tracks, the provider qualification evidence and the per-milestone release and recovery drill records.

## CLI surface

`npm run` exposes the local operators: `demo`, `start`, `plan`, `agent`, `mission`, `runtime`, `web`, `governance`, `autonomy`, `execution`, `build:edge-preview`, `accept:local-model`, `accept:release-local`, `accept:recovery`, `accept:performance`, `audit:offline`, `enterprise:offline`, `commerce:offline`, `migrate:hosted` and `rehearse:hosted`.

`npm run agent` is the tool-calling loop and needs a local model:

```sh
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=qwen2.5:1.5b npm run agent -- "count the words in 'red blue green'"
```

It prints every proposal, authorization decision, receipt and refusal, so the run is reconstructable from its own output.

Nothing in this package deploys to, or modifies, the existing Eternyx Universe.
