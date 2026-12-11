# Genesis security constitution

- Deny unknown tools, unexpected manifest fields and invalid arguments before execution.
- The model and the manifest are untrusted; neither can grant permissions. The current policy is a private, static local allowlist.
- No production access, paid inference, credential collection, external mutations, or network-enabled tools in Genesis.
- Future remote operations require authenticated identity, tenant isolation, resource-scoped grants, expiry, revocation, idempotency and auditable approvals enforced outside model control.
- Cybersecurity actions require verified authorization, target scope and isolated execution. Financial actions require independent transactional limits and approval policy.
- No external or privileged feature may be enabled simply because a user prompt requests it.
- Do not deploy this local prototype as a public service. Report suspected vulnerabilities privately to the repository owner, not with public secrets or exploit data.

## Agentic constitution mapping

The rules below are enforced in code outside model control. Each names the module that implements it.

| Article | Rule | Enforcement |
| --- | --- | --- |
| I | Identity is authenticated, never self-asserted. | `src/principal.mjs` — HMAC-SHA256 signed principals, constant-time verification, expiry. |
| II | Authority comes from a role, never from a request. | `src/principal.mjs` — role capability sets; a contract cannot widen them. |
| III | Autonomy is not privilege. | `src/principal.mjs` — L0–L5 limits and approval floors are separate from capabilities. |
| IV | Every mission has a validated contract. | `src/mission-protocol.mjs` — exact twelve-field contract, denied on any extra or missing field. |
| V | Scope is derived, not supplied. | `src/governed-runtime.mjs` — actor and tenant come from the verified principal. |
| VI | Money is limited by an independent ledger. | `src/cost-ledger.mjs` — integer micro-USD, ceiling set once, never raisable. |
| VII | Approvals are explicit where the effect is external. | `src/principal.mjs` — side-effecting capabilities always require approval except a preauthorizable set. |
| VIII | Grants are single use, scoped and expiring. | `src/sentinel.mjs` — one-use grants, scope match, expiry, revocation. |
| IX | History is tamper evident. | `src/audit-chain.mjs` — hash-chained, signed, append-only storage. |
| X | Every privileged action is recorded. | `src/audit-chain.mjs` — authorization, settlement, completion and failure entries. |
| XI | The model cannot widen its own mandate. | No module reads limits from model output; the contract is the only stated authority. |
| XII | Denial is the default. | `deny()` helpers and explicit checks in every module; the tool registry is a private allowlist. |
| XIII | Untrusted input is bounded before use. | Exact-key validation, length and format limits on every external field. |
| XIV | Higher autonomy never means higher security privilege. | Level limits bound delegation only; capability remains role-bound at every level. |
| XV | Failures are not retried into success. | Claim-before-publish and claim-before-settle ordering in the ledgers; uncertain states stay uncertain. |
| XVI | Local-only means local-only. | `src/local-web.mjs` denies foreign origins, proxy headers and framing; the loopback bind is unchanged. |
| XVII | Egress is denied unless it was registered. | `src/connector-transport.mjs` — locked by default, loopback origins only, path allowlist, bounded response, no redirect. |
| XVIII | A delegated worker holds no authority of its own. | `src/autonomy-worker.mjs` receives a task list only; the parent re-verifies every receipt and re-reserves the budget. |
| XIX | Local execution is reviewed, bounded and never shell-interpreted. | `src/execution-runtime.mjs` — operator-registered programs only, argv without a shell, constructed environment, anchored sandbox root, byte and time ceilings, process-group termination. |
| XX | An uncertain outcome is never guessed. | `src/objective-supervisor.mjs` — a lost worker settles as `interrupted`, never completed or cancelled; `src/objective-queue.mjs` — slot release happens only in the durable terminal settlement, and every read re-verifies each checkpoint against the reviewed graph. |
| XXI | A program that runs is confined by the kernel, and the confinement is part of what was approved. | `src/os-sandbox.mjs` — user, mount, pid, ipc, uts and network namespaces, `RLIMIT_CPU`, `RLIMIT_AS`, `RLIMIT_NPROC`, `RLIMIT_NOFILE` and `RLIMIT_FSIZE`, a real pseudo-terminal, and a host without the primitives refused rather than degraded; the declaration is frozen into the review manifest, so the reviewed hash commits to the confinement and not only to the command. |

## Current limits of these guarantees

The identity, cost and audit controls are real but local and single-process. The signing key is supplied by an operator and distributed by hand; there is no key rotation, no revocation list beyond expiry and no remote identity provider. The SQLite databases are plaintext and have no independent trust anchor, so an attacker with write access to the file can rewrite the money trail, and the audit chain detects but cannot prevent that. Tenant isolation is keying inside one database file, not separate databases per tenant. L3 delegation is implemented; L4 and L5 remain limits rather than behaviour, and no unattended scheduling exists. The connector transport can reach only loopback origins, so no public integration is established. These gaps are recorded in `docs/blueprint-status.md` and are not to be described as closed.

The local execution runtime contains the agent rather than the host. The program set, the arguments, the working directory, the environment, the time limit and the output ceiling are all operator-declared, and a caller can only choose an identifier and fill bounded values. The runtime proves that a reviewed, bounded and recorded command ran; it does not prove that the program is safe, and it does not confine what that program may then do. The operating-system sandbox in `src/os-sandbox.mjs` is that confinement — user, mount, pid, ipc, uts and network namespaces, the kernel's own cpu, memory, pid, file-descriptor and file-size limits, and a real pseudo-terminal — and the execution runtime can be given one, in which case the confinement is frozen into the review manifest and the reviewed hash commits to it. What remains open is the filesystem: the sandbox is not pivoted, so a confined program can still read what the operator can read; the pid limit is counted per real uid on the host and so bounds the operator's processes and not only the sandbox's; the user namespace is unprivileged and is a boundary against a program trying to escape and not a boundary against the kernel; no seccomp filter restricts which syscalls a confined program may make; and the confinement is opt-in, so a runtime installed without a sandbox still runs programs with the operator's own privileges and connectivity. The permission to confine is measured rather than assumed: a host that has the tools and forbids the user namespace is refused with `OS_SANDBOX_NAMESPACE_REFUSED` and its sandbox acceptance is recorded as skipped and never as passed.


The supervised runtime puts a real process boundary between the supervisor and the graph worker, but that boundary contains execution rather than isolating it. The worker is an OS process with the operator's privileges and connectivity, not a sandboxed guest, and its receipts are recomputed for correctness rather than for worker identity. The claim token identifies a process and a lease, not an authenticated principal, so it is not proof of who ran the work. The Agent's running store is plaintext SQLite on one host, so a writer with filesystem access can still rewrite a checkpoint or a settlement, and the integrity checks detect that but cannot prevent it. A lost worker is interrupted and left for an operator to review; there is no automatic repair and no distributed lock. The same rules now also run against a real hosted PostgreSQL (`src/hosted-supervised.mjs`), where the database owns the receipts, the claim and the slot, and a second owner is refused by the database's own reason codes. That hosted store is proven reachable but is not the store the Agent's own mission runner uses, its policies, API grants and account isolation remain deliberately absent, and the drill connects as the schema owner, which bypasses row level security.
