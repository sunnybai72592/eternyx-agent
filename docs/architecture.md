# Architecture decision record: Genesis

## Product boundary
A standalone agent repository and deployment lifecycle; integrate with Eternyx Universe via scoped APIs later. No shared privileged credentials. Preserve all existing workloads. Octad stays eight modules.

## Target systems
Core (reasoning/planning), Executive (objectives), Workforce (delegation), Execution (tools), Memory (knowledge), Connect (integrations), Compute (isolation), Perception (multimodal), Enterprise (business), Finance (governance), Engineering (software), Cyber (authorized security), Discovery (research), Sentinel (policy), Veritas (verification), Evolution (evaluated improvement). These are capability boundaries, not empty packages.

## Initial vertical slice
CLI -> strict manifest validation -> private allowlisted tool registry -> deterministic sequential execution -> output-specific verification -> in-memory result receipts. No identity claims, persistence, or external tools. The example objective is not interpreted by an AI. Future model output must be parsed as untrusted data. Hashes aid comparison but are not tamper-proof logs.

## Governance spine
A separate control plane sits between a caller and the tool registry. `src/principal.mjs` establishes who the caller is (signed, expiring, role-bound). `src/mission-protocol.mjs` establishes what the caller may attempt (a validated contract bounded by the principal's autonomy level). `src/cost-ledger.mjs` establishes what the attempt may spend (integer micro-USD against a ceiling set once). `src/audit-chain.mjs` establishes what actually happened (append-only, hash-chained, signed). `src/sentinel.mjs` establishes which single attempt may run now (one-use, scoped, expiring). `src/governed-runtime.mjs` composes them in a fixed order so that no step can widen the next.

The control plane is deliberately outside model control. No module reads a limit, a capability or an identity from model output; the mission contract is the only artifact that states an intent to be authorized.

## Local execution

`src/execution-runtime.mjs` extends the control plane to local processes. The programs, arguments, working directories, limits and costs are operator declarations, registered once and immutable for the life of the runtime. A caller selects an identifier and supplies bounded values, and the process is spawned with an argument vector rather than a command string, so a value can never become syntax. The child environment is constructed rather than inherited and the sandbox root is anchored by device and inode. Time and output ceilings terminate the process group, the reservation is taken before the spawn and the charge after it, and the receipt can be verified independently of the runtime that produced it. See `docs/execution-runtime.md`.

## Future work and gates
- Model gateway: explicit providers, validated outputs, limits and actual inference tests.
- Persistent runtime: durable state, ownership, authorization, restart recovery and concurrency tests.
- Engineering: isolated build/test workflows and reviewed changes.
- Cyber: authorized targets, scoped assessments, evidence and remediation.
- Enterprise: marketplace sandbox, inventory, listings, orders, advertising, reconciliation and protected payment workflows; provider scopes and terms apply.
- Universe: all nine pillars plus Octad through versioned, least-privilege contracts, with unavailable capabilities denied.
- Release: mandatory CI green, independent security tests, recovery exercises and explicit deployment authorization. No paid infrastructure activation without owner approval.
