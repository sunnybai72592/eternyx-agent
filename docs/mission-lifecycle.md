# Mission lifecycle — local review-to-execution

One trusted in-process session owns a single mission. A model adapter proposes a bounded manifest; the session validates it, captures an immutable internal copy, and exposes review snapshots. The operator must approve the exact digest before Sentinel grants execution. Approval does not run the tools. Execution synchronously consumes the grant and checks receipt count, verification and the mission digest. Cancellation cannot reverse completed work or abort arbitrary model code, but it discards late planning results and revokes unused grants. Failed and unsupported sessions are terminal; start a new session to retry. No persistence, real user authentication, background jobs, external actions or production permissions.

Optional interactive local trial after installing a trusted local Ollama server with cloud features disabled and an already installed local model:
```powershell
$env:ETERNYX_LOCAL_MODEL="1"
$env:ETERNYX_MODEL="qwen2.5:0.5b"
npm.cmd run mission -- "Add 12, 25 and 8"
```
Review all proposed task inputs; type the exact approval shown or cancel. This command requires an interactive terminal. No provider download is performed. Clear both environment variables after the test. CI uses synthetic model output and real computation; live language-model acceptance is still required.

## Deployment boundary
Proposed architecture: separate PostgreSQL/auth/data backend (Supabase candidate), independently deployed worker runtime (local or eligible OCI compute), web hosting/gateway (Cloudflare candidate). Firebase is an alternative rather than a duplicate identity/data store. No cloud resource is created or selected by this code. Preserve existing Universe workloads and keep external tools disabled. Persisted mission ownership, transactions, leases, idempotency, revocation and authenticated review are future prerequisites to hosted operation.
