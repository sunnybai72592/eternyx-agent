# Commercial Foundation Phase 03A — Provider qualification

Review date: 2026-12-09. Decision: research recorded; live activation BLOCKED. Offline mocked transport may be proposed in Phase 03B. This record is not legal advice, an execution grant, or a runtime configuration.

## 1. Baseline and scope

Agent main 2dd5b3b36b0c94a7666f57686b503540d43a0750 (PR #192): all three PR and all three main workflows succeeded. Universe main 1944dbe16f74c2808da2b592e76183b94508c7f6 (PR #1074): three PR workflows and one main workflow succeeded. Preserve the pinned shared v1 contract, its offline-only admission, current Groq and Ollama adapters, existing hosted restrictions, authentication, entitlements and billing. Agent holds the initial qualification record for both products; do not duplicate or independently mutate the contract.

## 2. Initial candidate

OpenRouter catalog lists meta/muse-ember-1.1:free. Proposed transport is POST https://openrouter.ai/api/v1/chat/completions; proposed sole provider slug meta (consistent with founder's earlier synthetic tests, not newly attested). Earlier user-reported tests support feasibility of text and bounded tool proposals, not current service reliability or commercial permission. The model page was unavailable to full-page retrieval; the public search listing confirms the identifier, and the free collection describes zero-listed pricing. Exact endpoint price, support for required parameters, model response identity, current availability and account eligibility remain unverified. No call was made. Start with synthetic text only; tools, streaming, JSON schema support, audio, embeddings, decisions, aliases and automatic routing remain out of scope for initial live acceptance.

## 3. Commercial and geographic review

OpenRouter terms sections 5.1–5.9 contemplate customer use inside an integrated product, conditional on applicable Model Terms and customer compliance. Section 7 prohibits raw API access resale, competing services and quota circumvention. Sections 7–8 require prior written approval for model red-teaming. Sell Eternyx workflows, not raw provider access or transferable API credentials. Keep adversarial model testing offline unless specifically approved. Meta's terms search excerpts address integrated products and hosted-platform terms, and its AUP requires oversight of agent actions. Exact hosted-platform applicability, geographic eligibility (including the operator and intended customer jurisdictions), output rights, restricted use cases and downstream customer disclosures remain open. Do not bypass geographic restrictions. Commercial legal/merchant/privacy review, including applicable cross-border transfer requirements, is required before customer traffic. No commercial clearance is claimed.

## 4. Privacy and account controls

OpenRouter's provider directory lists Meta with 30-day retention and no training; this is directory-level information, not a guarantee for the exact free endpoint. OpenRouter's privacy policy states that inputs go to the selected provider. No real customer prompts, private code, documents, credentials, identifiers, logs or production data in the initial pilot. A trusted operator must establish synthetic provenance independently of the request's dataClass field. Confirm account logging, training opt-out, and endpoint eligibility before any call. For later customer data, require verified endpoint-level retention policy and separately approved privacy requirements; if ZDR is required, route only to eligible endpoints and fail closed if unavailable. Never weaken privacy controls to obtain a response. No account settings were inspected or changed.

## 5. Quotas and economics

OpenRouter's free-model collection documents 20 requests/minute and 50/day for :free variants without qualifying purchased credits; 1,000/day after $10 in purchased credits (threshold may account for fees). Failed attempts count. Other zero-priced modalities can have different limits or funding requirements. These are shared upstream allowances, not per-customer entitlements or guarantees. Use a conservative planning cap of 40 attempts/day, 10/minute and one in flight across both products; these are proposed lower caps, not observed account limits or implemented enforcement. Actual quota and reset semantics must be checked; other account usage reduces available capacity. No credits, automatic recharge, subscription or paid fallback authorized. Do not use multiple accounts to evade limits. Free usage can disappear; local product functions should remain available independently. Paid plans require separately reviewed unit economics and merchant approval.

## 6. Phase 03B — Mock-only transport acceptance

- Fixed host/path and exact model allowlist; no user-supplied endpoints, provider credentials, arbitrary headers, model aliases, or fallback lists.
- Mocked fetch/transport only, no live egress or environment credentials. Reject unsupported modalities and unapproved requests; preserve v1 offline-only route semantics.
- Propose provider-only routing, allow_fallbacks false, require_parameters where supported, deny training/data collection and explicit zero ceilings for all relevant pricing components (prompt/completion/request/image where applicable). Confirm exact endpoint support, units and zero-value semantics before live use; do not assume a :free suffix or max_price alone guarantees no charges. No automatic retries or paid fallback.
- Bounded nonstreamed response decoding, timeout, exact expected model/provider checks, one completed text choice, bounded output, rejection of unexpected tool/partial/error results, no raw upstream error or reasoning exposure.
- Normalize reported usage without inventing zero; missing, contradictory, ambiguous or positive cost must stop admission and require reconciliation. Never infer safe refunds from transport failure. Mock tests cannot establish live enforcement, provider truthfulness or real cost.
- Keep transport unconnected to deployed entry points. Do not widen the reviewed shared contract until a coordinated version change is accepted in both repositories.

## 7. Phase 03C–03F gates

03C: atomically reserve attempts across users and both products before dispatch; durable shared minute/day and concurrency controls, deduplication, rate-limit handling, crash recovery, unknown-cost reconciliation, server-only credentials and independently verified pricing. No paid infrastructure. A process-local counter is not sufficient for hosted multi-instance enforcement.
03D: explicitly approved bounded synthetic staging attempt only after exact route, terms, geography, privacy, actual account settings and zero-cost controls are verified. Keep provider identity and usage evidence without storing prompt content or secrets. Stop on uncertainty; do not automatically retry. No customer or production traffic.
03E: separately reviewed tool proposal validation, schema checks, approval binding, independent runtime verification and multi-turn protocol handling. No unrestricted autonomy.
03F: controlled Universe integration behind existing identity and entitlement controls, no silent activation. Phase 04 handles paid usage and subscriptions after separate merchant and spend approval.

## 8. Source register and review limitations

- https://openrouter.ai/terms (sections 3, 4, 5, 7, 8, 10)
- https://openrouter.ai/privacy
- https://openrouter.ai/collections/free-models
- https://openrouter.ai/meta/muse-ember-1.1:free (search listing only)
- https://openrouter.ai/providers (provider-directory evidence)
- https://openrouter.ai/docs/guides/routing/provider-selection (routing controls and price units)
- https://dev.meta.ai/legal/terms-of-service (indexed hosted-platform/integrated-product terms excerpts)
- https://dev.meta.ai/legal/geographic-use-policy (identified; complete policy unavailable)
- https://dev.meta.ai/legal/acceptable-use-policy (indexed oversight restrictions)

These are public-source observations as of the review date, not contractual approval or durable price promises. Model and provider terms may change. The machine-readable research record is docs/provider-qualification/openrouter-muse-2026-12-09.json. It is documentation, not a runtime allowlist. All ten live gates remain pending. Subsequent approval must be explicit, evidence-backed and tied to the specific route and release revision. No secrets, runtime changes, database changes, deployment or expenditure.

### Basic plan endpoint preflight

From the repository root, check the reviewed OpenRouter candidate against its current public listing. On Windows PowerShell:

```powershell
curl.exe -fsS "https://openrouter.ai/api/v1/models/meta/muse-ember-1.1:free/endpoints" | node scripts/basic-provider-preflight.mjs
```

On Linux or macOS use `curl` in the same command. This reads public metadata without credentials. The preflight checks exact model and provider identity, endpoint status, listed zero prices and tool-call support. A passing result permits consideration for a synthetic probe. Live inference, actual account quotas, geographic and commercial eligibility, and model answer quality require separate evidence.

### Synthetic Basic staging probe

With the staging OpenRouter credential supplied to the operator process as
`ETERNYX_STAGING_OPENROUTER_KEY`, run `node scripts/basic-staging-probe.mjs --staging`.
This is a standalone operator command. It checks the public catalog first, then
requests at most two completions from the pinned free model and provider per invocation.
Choose one fixed synthetic case with the optional argument after `--staging`:

| Case | Objective | Expected local result |
| --- | --- | --- |
| `sum` (default) | Sum `[17,-4,9]` | 22 |
| `summary` | Summarize `[8,-3,8,0]` | Count 4, sum 13, minimum -3, maximum 8 |
| `columns` | Total columns of `[[7,-4],[0,9],[-2,1]]` | Three rows, totals 5 and 6 |

For example, run `node scripts/basic-staging-probe.mjs --staging columns`.
Each invocation permits only its case's tool and exact inputs. The provider receives the synthetic objective, tool schema
and verified tool result. A second call asks for the final JSON answer. Both
responses must report zero cost and match the pinned identities. Null cost means
the upstream cost is unknown. The command never retries. Inspect the provider's
activity before repeating an ambiguous attempt. The printed report covers this
one invocation. Shared quotas, production activation and customer traffic remain
separate deployment work.

### Offline review of the three Basic probe reports

Save the JSON output of each staging invocation as UTF-8. Run
`node scripts/basic-staging-review.mjs sum.json summary.json columns.json` to
review the set. File order is arbitrary. You can supply fewer files to see
which cases are missing. Exit code 0 means all three saved reports agree with
the expected answers, independently checked local receipts and two reported zero
costs per case. Exit code 1 indicates incomplete or inconsistent evidence and
2 indicates unreadable or invalid input. Older reports without the verified
answer return ANSWER_UNCONFIRMED if the other checks pass. Provider origin and
billing require corroboration from the provider's own activity records.

### Corroborate provider activity

New probe reports record one OpenRouter generation ID per completion attempt.
A missing ID stays null. With the staging key available, run
`node scripts/basic-staging-review.mjs --activity sum.json summary.json columns.json`.
After local review, this checks all six IDs for uniqueness before issuing up to
six authenticated GET requests to the fixed OpenRouter generation metadata endpoint.
Each record must match its submitted ID, the pinned model and provider, a completed
tool-call or final-answer turn as appropriate, and numeric zero total cost.
An unavailable or mismatched record stops the check. The command never replays
inference. Metadata corroborates the submitted IDs and their costs; it cannot
establish which prompt or local receipt produced them. Old reports remain
readable offline but need independently captured IDs for activity review.

### Run all three cases and check provider activity

With the staging key in the operator environment, run
`node scripts/basic-qualification-run.mjs --staging basic-run-001`.
Supply a new directory under an existing private parent. The command runs the
three fixed cases sequentially (at most six completions), saves each report,
then performs up to six read-only generation lookups. It exits 0 only when all
cases and metadata match. Exit 1 indicates an unsuccessful assessment, and 2
indicates an invocation error or interruption. The run never retries inference.

Each case gets a started marker before the probe. A marker without a case report
means its dispatch outcome is unknown. Keep that directory and inspect provider
activity before starting another run. A reused directory is rejected. For a
metadata-only failure, run the existing activity reviewer on the three saved
reports to repeat the lookups without repeating inference.

The qualification runner also publishes a started record immediately before each
completion request and a response record after reading its JSON. For example,
`sum-attempt-1-response.json` preserves the returned generation ID and reported
cost even if the process exits during the second request. A response record can
describe a rejected response. Only the case report records objective verification.
Missing or invalid IDs and costs stay null. A started record without a response
leaves the outcome uncertain. Inspect provider activity before issuing another
completion. These records address process interruption; host storage loss is
outside their guarantee.
