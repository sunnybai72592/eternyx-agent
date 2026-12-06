# ETERNYX Agent — Genesis 0.1.0

Standalone universal autonomous intelligence project. This first local slice is a deterministic mission executor, **not an AI model or production service**. It executes two real, read-only computation tools, checks output, and produces receipts. Objectives are descriptive; the caller supplies the task manifest explicitly. No external operations, authentication, hosted persistence, payments, scanning, shell execution are implemented. Optional local-model planning is separate from execution.

## Run locally
Node.js 22.13+ (latest 22.x patch recommended) and npm required. No third-party runtime dependencies.

```sh
npm ci --ignore-scripts
npm test
npm run demo
npm start -- examples/mission.json
```

The CLI reads a local JSON manifest (maximum 256 KiB). A mission is a nonempty objective and up to eight tasks. Allowed tools are `math.sum` (bounded integer array) and `text.stats` (bounded string). The full mission is checked before execution. Output receipts include SHA-256 digests; these are not signed or durable audit evidence. Cost is zero for the implemented local tools, excluding the user's own computing costs. This is trusted single-user local code; do not expose it as an API or process untrusted files without further isolation.

## Next milestones
1. Review Genesis in a private repository and verify hosted CI (standard GitHub-hosted minutes may count against plan limits).
2. Add model adapter and structured planner, with explicit configuration and no default paid provider.
3. Introduce authenticated tenant boundaries, durable mission storage, approvals, cancellation and independent policy checks before any external tool.
4. Add bounded parallel workforce, sandboxed browser and code runtime, then scoped connectors to Universe, commerce and security labs.

See `docs/architecture.md` and `SECURITY.md` for the initial engineering contract. Nothing in this package deploys or modifies the existing Eternyx Universe.

## Sentinel authorization
The local runtime now supports one-time mission-bound approvals, expiry and revocation. See [Sentinel design](docs/sentinel.md). The CLI still supports the original demo; do not expose these local APIs to untrusted clients.

## Awakening
Optional model-independent planning via a trusted local Ollama server. See [Awakening](docs/awakening.md). Plans await manual review; no automatic execution or paid providers. Actual model acceptance remains pending.

## Mission lifecycle
The opt-in interactive `npm run mission -- "objective"` command reviews a model proposal before granting local execution. See [mission lifecycle](docs/mission-lifecycle.md). No live model acceptance or hosted operation is implied.

## Workforce
The bounded local coordinator supports overlapping planning, queued priorities, independent reviews and cancellation. See [Workforce design](docs/workforce.md). No automatic execution, hosted workers or durable queue yet.

## Parallel graph execution
Fixed local worker threads run reviewed dependency graphs with bounded concurrency, cancellation and parent receipt checks. See [parallel graph](docs/parallel-graph.md). Not a general code sandbox or hosted runtime.

## Persistent memory
Explicit local SQLite storage for notes, preferences, knowledge, procedures and projects, with scope checks, quotas, search, revision control and deletion. See [memory](docs/memory.md). No automatic retention or hosted authentication.

## Local web workspace
Run `npm run web` and open http://127.0.0.1:4173 for a functional local mission review and execution UI. See [local web](docs/local-web.md). Do not expose the local server publicly.

## Hosted database preparation
The dormant private PostgreSQL schema is a review candidate, not deployed. See [PostgreSQL foundation](docs/postgres-foundation.md). CI uses disposable PostgreSQL 17; no hosted project is modified.

## Hosted migration and rollback rehearsal
The supervised runtime and the account profile schema now have a generated Supabase CLI migration in `supabase/migrations/`, a matching rollback in `supabase/rollback/`, a read-only hosted preflight and a rehearsal that applies, rolls back and reapplies them on a disposable PostgreSQL instance. See [hosted migration](docs/hosted-migration.md). No migration has been applied to a hosted project and no API grant is enabled.

## Transactional lifecycle candidate
Private, non-exposed PostgreSQL review, approval, one-time claim, revocation and terminal failure routines. See [lifecycle](docs/postgres-lifecycle.md). Not deployed or exposed.

## Verified completion candidate
Private atomic receipt verification and explicit stale-execution failure reconciliation. See [completion](docs/postgres-completion.md). No hosted deployment or automatic retries.

## Account foundation candidate
Dormant profile schema, owner-bound RLS and rollback-only prospective permission tests. See [accounts](docs/postgres-accounts.md). Real authentication and hosted integration remain pending.

## Authentication gateway
Opt-in server-only Auth identity verification adapter for the dedicated Agent project, with synthetic tests. See [identity gateway](docs/identity-gateway.md). No route mounted or execution access enabled.

## Session integration candidate
Opt-in server-only per-caller sign-in, PKCE confirmation, refresh and logout controller. See [auth session](docs/auth-session.md). No mounted routes or hosted activation.

## Local AI planning workspace
Optional Ollama-backed objective planning in the local browser, disabled by default. Proposals require existing explicit approval. See [local web](docs/local-web.md). No actual model acceptance yet.

## Isolated account preview
Opt-in account-only loopback interface, with all workspace actions locked. See [account preview](docs/account-preview.md). Not enabled by the ordinary web CLI.

## Cloudflare preview preparation
Build an isolated static-only preview using npm run build:edge-preview. See [deployment preparation](docs/cloudflare-preview.md). No Cloudflare deployment or live service activation.

## Compute control-plane rehearsal
Default-locked, explicitly enabled local graph job admission and dispatch controller. See [compute controller](docs/compute-controller.md). No hosted execution or provider activation.

## Advanced local tools
Five deterministic local tools, including integer summaries, literal search and table column totals. See [advanced tools](docs/advanced-tools.md). Hosted database admission remains limited to the original two tools.

## Executive workforce batch
Default-locked supervised local multi-objective planning and bounded parallel execution. See [executive batch](docs/executive-batch.md). No hosted runtime or autonomous approvals.

## Engineering workspace
Default-locked virtual source inspection and reviewed model-proposed replacements. See [engineering workspace](docs/engineering-workspace.md). No repository writes or generated-code execution.

## Cybersecurity intelligence
Default-locked offline assessment of explicitly supplied security evidence. See [offline baseline](docs/security-assessment.md). No active scanning or remediation execution.

## Enterprise intelligence
Offline order, inventory and gross-margin review with evidence-bound approval. See [enterprise review](docs/enterprise-review.md). No financial account access or order mutations.

## Universe integration contract
Default-locked signed offline status bridge for nine pillars and eight Octad capabilities. See [Universe bridge](docs/universe-bridge.md). No live integration or external actions.

## Release Detective
Compare two exact commits on a public GitHub repository and inspect recorded push workflows and deployment evidence. See [Release Detective](docs/release-detective.md). Read-only local CLI; no credentials, models or deployments required.

## Research and discovery
Default-locked offline lexical source retrieval and optional local-model interpretation with exact quotation validation. See [Discovery](docs/discovery.md). Claims are unverified; no live web access.

## Business automation
Default-locked local enterprise alert workflows producing explicitly approved draft follow-ups. See [business automation](docs/business-automation.md). No scheduler or external actions.

## Commerce intelligence
Offline normalized seller settlement reconciliation with per-order exceptions and evidence-bound review. See [commerce review](docs/commerce-review.md). No Amazon account connection or financial mutations.

## Intelligence Operating System kernel
Unified reviewed local dispatch across six analytical capabilities, including bounded BMP and PCM WAV inspection. See [Intelligence kernel](docs/intelligence-kernel.md). No hosted or remote activation.

## Model-independent Intelligence OS
Purpose-bound model routing, reviewed objective planning and signed offline Universe status integration. See [Intelligence OS](docs/intelligence-os.md). No external provider or hosted activation.

## Persistent objectives and workforce
Dedicated default-locked SQLite objective queue with durable exact approvals, priority claims, real fixed workers, interruption recovery and a durable cancellation ledger that distinguishes requested, acknowledged and abandoned cancellations. The ledger is readable through the operations API and shown in the local workspace. See [objective queue](docs/objective-queue.md). No automatic retry or hosted execution.

## Authenticated principal authority
Signed, expiring principals with role-bound capability sets and L0–L5 limits, replacing self-asserted actor and tenant labels. See [principal authority](docs/principal-authority.md). No remote identity provider, key rotation or revocation list.

## Mission contract and cost enforcement
Validated blueprint mission contracts with an independent integer micro-USD ledger whose ceiling is set once and never raised. See [mission protocol](docs/mission-protocol.md). No hosted spend and no external transactions.

## Tamper-evident audit chain
Append-only, hash-chained and signed record of authorization, settlement, completion and failure. See [audit chain](docs/audit-chain.md). No external anchoring and plaintext storage.

## Governed runtime
One execution path combining a verified principal, a validated contract, a reserved budget, a single-use grant and the audit trail. See [governed runtime](docs/governed-runtime.md). Local only; L3–L5 remain limits rather than unattended scheduling.

## Connector transport
Real outbound calls to operator-registered loopback origins, under a verified principal, with reviewed writes, derived idempotency keys, bounded responses and recorded receipts. See [connector transport](docs/connector-transport.md). No public egress, credentials or remote integration.

## Delegation runtime (L3)
Real multi-worker delegation under a reviewed plan, with a verified principal, a reserved budget and parent-side re-verification of every worker receipt. See [autonomy runtime](docs/autonomy-runtime.md). L4 and L5 remain limits rather than behaviour.

## Governed local execution
Operator-registered programs run under the same principal, ledger and audit chain, with an argument vector instead of a shell, a constructed environment, an anchored sandbox root, byte and time ceilings and process-group termination. See [execution runtime](docs/execution-runtime.md). No pseudo-terminal, no OS sandbox and no CPU or memory limit on the child.
