# Master Blueprint V1.0 implementation review

This review covers the standalone Agent at commit `79dbc033` and identifies the durable-receipt change introduced alongside it. Evidence comes from the Agent source, test fixtures and executable acceptance paths. Universe development, illustrative workforce counts and the blueprint's initial dashboard do not establish Agent readiness.

| Roadmap phase | Demonstrated in the Agent | Next acceptance evidence |
| --- | --- | --- |
| 00 Genesis | Independent repository, CI, CLI, local web workspace, static preview build and fixed tool registry. See `test/core.test.mjs` and `test/edge-preview.test.mjs`. | Maintain the reproducible baseline as capabilities expand. |
| 01 Cognitive Core | CORE plans with replaceable purpose-bound adapters, validates model output and can decline unsupported objectives. Selected memory can supply context. | Record a real local model digest and task-specific results using the existing acceptance runner. |
| 02 Execution & Governance | EXECUTION runs reviewed local tasks. SENTINEL enforces one-use grants. VERITAS checks deterministic receipts. The operations workspace exercises six engines over loopback HTTP. Signed principals, validated mission contracts, an independent cost ledger and a signed append-only audit chain now back the governance path; see `src/governed-runtime.mjs`. | Independently validate authenticated identity, revocation and audit evidence across a hosted execution boundary. |
| 03 Parallel Workforce | EXECUTIVE schedules bounded priority batches. WORKFORCE executes dependency graphs in threads; separate tests exercise failure isolation and concurrent SQLite claims. The delegation runtime adds L3 multi-worker delegation with a parallelism budget and parent-verified receipts. | Demonstrate cancellation through worker termination and durable task checkpoints across process loss. |
| 04 Persistent Intelligence | MEMORY supports scoped SQLite CRUD, export, explicit context selection and restart. Search is literal. | Test authenticated multi-account isolation, semantic retrieval, encryption and backup recovery. |
| 05 Universal Computer Runtime | COMPUTE controls fixed local worker threads with deadlines and limits. A governed local execution runtime now runs operator-registered programs under the identity plane, the cost ledger and the audit chain, with a constructed environment, an anchored sandbox root, byte and time ceilings and process-group termination; see `src/execution-runtime.mjs`. | Demonstrate an isolated browser or file task with enforced resource boundaries and termination. General desktop and terminal operation remain outstanding. |
| 06 Full-Stack Engineering | ENGINEERING stages reviewed edits to selected virtual source files. | Build and test an actual application in isolation and deliver the reviewed change through a repository integration. |
| 07 Cybersecurity Intelligence | CYBER assesses supplied configuration snapshots and verifies report consistency. | Show an authorized defensive review with source evidence, remediation and a passing regression test. |
| 08 Universe Integration | CONNECT verifies signed offline status for nine pillars and eight Octad capabilities. | Verify an authenticated, least-privilege workflow against one pillar, including revocation and denial, before expanding. |
| 09 Enterprise Intelligence | ENTERPRISE analyzes inventory, orders and margin. FINANCE reconciles seller snapshots. Reviewed rules create business drafts. DISCOVERY searches local sources with line-based evidence. | Exercise a complete simulated operating cycle through an interruption, reconciliation and recovery. |
| 10 Amazon & Commerce | Generic seller settlement reconciliation works offline. | Verify an official sandbox seller operation end to end, including account scoping and replay handling. |
| 11 Universal Integrations | A fixed registry and a specialized Universe contract provide limited integration boundaries. A real transport now performs calls to operator-registered loopback origins under a verified principal; see `src/connector-transport.mjs`. | Demonstrate an independently implemented connector using a scoped SDK without changing CORE, and prove the transport against a public origin with credentials and rate limits. |
| 12 Multimodal Intelligence | PERCEPTION inspects BMP pixels and PCM WAV samples. The web workspace can submit a one-pixel example. | Verify semantic image, audio or video understanding against labeled inputs and a usable deliverable. |
| 13 Continuous Autonomy | Durable objectives survive restart. Manual recovery marks expired claims interrupted; late results cannot revive them. L3 delegation now runs real worker threads under a reviewed plan with a reserved budget and parent-side receipt verification; see `src/autonomy-runtime.mjs`. | Verify safe resume, cancellation and duplicate-action prevention before enabling scheduled or external work. |
| 14 Sovereign Intelligence | Deterministic execution works without inference. EVOLUTION compares offline planning responses and gates human review. | Use independently captured, held-out results to measure actual model quality and resource use. |
| 15 Production Excellence | Local acceptance, disposable PostgreSQL CI and a static preview build cover separate parts of the system. | Measure latency and resource ceilings on representative workloads, exercise disaster recovery, and complete browser, accessibility, isolation and security acceptance before a release decision. |

## Current operator boundary

The demonstrated operations workspace fits L2 for its six reviewed local capabilities. That description applies to a trusted loopback operator. It does not establish public multi-tenant L2 or a delegated L4–L5 workforce: L3 delegation is now implemented under a reviewed plan, but coordinated multi-objective management and continuous unattended operation still require their own evidence. Dynamic specialists, general computer control, production spending and continuous business management remain open.

## Governance spine closed after this review

Three gaps in the phase table above were structural rather than incremental, and are now addressed by dedicated subsystems rather than by wording.

**Authenticated identity.** Before this work every tenant and actor in the runtime was a caller-supplied label. `src/sentinel.mjs` stated that actor and tenant were not authenticated identities, and the `audit_events` table in the PostgreSQL schema had no writer anywhere in `src/`. `src/principal.mjs` now issues and verifies HMAC-SHA256 signed principals with role-bound capability sets and L0–L5 limits; `src/audit-chain.mjs` writes an append-only, hash-chained and signed record that the `audit_events` schema described but did not implement.

**Cost enforcement.** `localPolicy.maxCostUsd` was declared in `src/core.mjs` and never read, and `costUsd: 0` was hardcoded at six sites. The ceiling is now read: `src/core.mjs` computes a mission cost in integer micro-USD and denies a mission above it, `src/cost-ledger.mjs` holds the authoritative budget with a ceiling that can never be raised, and `src/mission-protocol.mjs` validates the blueprint section 15 contract that states the limit.

**Composed governance.** `src/governed-runtime.mjs` runs a mission under a verified principal, a validated contract, a reserved budget, a single-use sentinel grant and an audit trail. The scope of the operation is derived from the principal rather than supplied by the caller.

**Egress and delegation.** `src/connector-transport.mjs` performs real outbound calls, but only to operator-registered loopback origins, under a verified principal, with a reviewed write, a derived idempotency key and a bounded response. `src/autonomy-runtime.mjs` implements L3 delegation with real worker threads, a reviewed plan, a reserved budget and parent-side re-verification of every receipt.

What this does not close: the signing key is distributed by hand, with no rotation and no revocation list beyond expiry; the SQLite stores are plaintext with no independent trust anchor; tenant isolation is record keying inside one file rather than separate databases; L4 and L5 exist as limits and gates, not as unattended scheduling; there is still no terminal or video runtime, no semantic memory, no public egress with credentials, and no inter-part dependency scheduling in delegation. The `Articles I–XVIII` mapping and the limits of these guarantees are recorded in `SECURITY.md`.

## Local execution added after this review

The blueprint's universal computer runtime needs a process boundary, and this review found the Agent had no governed one: `src/process-compute.mjs` could only run a fixed in-repo worker on a fixed task, and nothing could start an operator-selected program at all. `src/execution-runtime.mjs` closes that specific gap.

A command is now operator state rather than caller state. The operator declares the program, the argument vector, the fillable inputs, the working directory, the cost model, the output ceiling and the time limit; the caller may only choose an identifier and supply bounded values. There is no shell, so a value is data and never syntax. The environment is constructed rather than inherited, so a secret in the operator's environment does not reach the child. The sandbox root is anchored by device and inode and refused if it was replaced. The process is killed as a group when it exceeds its limits or is cancelled.

Authority and money are the governed runtime's, not the caller's: a verified principal holding `tool.shell`, a contract naming `shell.<command id>`, an exact `APPROVE <hash>` confirmation over the resolved program, arguments, directory, inputs, limits and cost, a reservation taken before the spawn and a charge taken after it.

What this does not close: there is no pseudo-terminal, no interactive session, no CPU or memory limit on the child and no operating-system sandbox, so a reviewed program still runs with the operator's privileges and connectivity. The runtime proves that a reviewed, bounded and recorded command ran; it does not confine what that program may then do. `SECURITY.md` records this as Article XIX.

## First gap addressed after this review

The durable queue verified receipts at dispatch. Its read path checked stored hashes, yet a completed row could be returned without a result. The accompanying change requires completion evidence on read and verifies each receipt against the corresponding reviewed task, including after reopening the database. Run `node --test test/objective-queue.test.mjs` for the missing-evidence and inconsistent-result cases.

This check establishes deterministic output consistency within the trusted local database. Authenticating worker identity and protecting against replacement of the entire database require an independent trust anchor. SQLite remains plaintext.

## Second gap addressed after this review

A cancellation was a marker on the objective row and nothing else. A request made by one store against a claim owned by another left the same durable trace as one the owning worker had already honoured, so a reader could not tell a stopped worker from a request that was never observed. The claim was still `running`, the slot was still occupied, and only the objective's error field distinguished the two cases.

The queue now keeps a separate owner-scoped cancellation ledger, written in the same transaction as the request marker and before any worker can observe it. A request moves to `acknowledged` only after the owning dispatcher stopped the worker, finished cleanup and committed the terminal `cancelled` state. A request against a process that was lost is recovered as `abandoned`, never `acknowledged`, because recovery interrupts the objective rather than confirming the cancellation. A pre-claim cancellation, where no worker ever started, is acknowledged in the transaction that cancels the objective. The ledger is a foreign-key child of the objective, so a request cannot outlive its subject, and the queue schema moves to version 2 with an in-place migration from version 1.

The operator view follows the storage. `/api/operations/queue/cancellations` exposes the owner-scoped ledger and the Operations workspace shows the state beside each objective, so an unacknowledged request reads differently from a confirmed one. Cancelling a claim owned by another process records a durable request instead of failing, because the browser cannot stop a worker it does not own. A real Chrome journey in `test/queue-browser.test.mjs` drives submission, exact-command approval, a cancellation request against a claim held by a second process and the later acknowledgement; the local release gate records a `durable-cancellation-ledger` check.

This does not close: the ledger records that a request was made and whether a process confirmed it, not who made it or why. There is still no authenticated actor, no remote termination and no independent trust anchor, so a writer with filesystem access can still forge a request or its acknowledgement. SQLite remains plaintext and single-file.

## Third gap addressed after this review

Mission Control had no browser acceptance at all. Review, cancellation and receipt inspection were covered only by HTTP tests against the endpoints, so nothing established that an operator could reach those controls with the keyboard, that the layout held at a phone width, or that a receipt on screen still belonged to the mission it appeared to describe. The background rehearsal panel had the same gap in a sharper form: the newest saved run was chosen by comparing creation timestamps with the identifier as a tie-break, so two runs prepared in the same clock tick had no exact newest member, and a reader could not tell which saved receipts were current.

The queue now exposes its own creation order. `listByCreation` returns records in the order their rows were inserted, which is durable across restarts and cannot be reordered by a clock tie, and the mission demo API names the newest saved run as `latestId` beside the list. The Mission Control page states which mission the visible receipts belong to: while the objective, tool and payload still describe the approved mission the panel says so, and changing any input marks the receipts as belonging to an earlier mission. The rehearsal panel labels every saved run "latest run" or "earlier run" and keeps an earlier run's receipts readable while stating that they are not the latest one. The generic button minimum is 44 pixels so the primary controls meet a touch target.

A real Chrome journey in `test/mission-control-browser.test.mjs` drives the local server at 1280 and 390 pixels wide: it reviews a manual mission, cancels it, reviews it again, approves it with the checkbox and inspects the verified receipts, activating every control with the keyboard, tabbing to the form fields, checking that the page and the results panel never scroll sideways, checking that the review controls are at least 44 pixels tall, and confirming the focus ring is a visible 3px outline. It then prepares two saved rehearsal runs, completes one with a separate worker process and selects the earlier run to confirm the labelling. The local release gate records a `mission-control-review-and-receipt-freshness` check over the same review, cancellation, receipt and newest-run semantics.

This does not close: no screen-reader narration, contrast ratio, forced-colors or other-browser behaviour is measured, and the receipt freshness label is a presentation statement rather than a durable receipt store. The browser is headless Chrome only, the run is a single local operator, and the saved rehearsal runs still live in a plaintext SQLite file with no authenticated actor. Blueprint item 2, running cancellation and crash recovery in separate processes, remains open.

## Order of the next acceptance work

1. Exercise running cancellation and crash recovery in separate processes. Observe worker termination, slot release and durable state before admitting replacement work.
2. Run the existing inference acceptance on an approved local model. Record model digest, held-out task quality, elapsed time and failures alongside the deterministic replay baseline.
3. Use those results in the release gates before connecting hosted identities or a live external system. Keep the Agent repository and Universe credentials separate.

## Subsequent milestones

PR #42 adds a desktop/narrow Chrome acceptance journey, owning-store running cancellation and PID-aware recovery. The cross-store cancellation candidate builds on that implementation: it persists an owner-scoped request, retains the running slot until cleanup, and preserves the PID guard and interruption semantics. Its new regression tests must pass before crediting the candidate as verified. Hosted execution and authenticated remote cancellation remain locked.
