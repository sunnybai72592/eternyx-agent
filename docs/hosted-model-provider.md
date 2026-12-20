# The hosted model plane

P4 · A real model.

> **Planning and chat run against a chosen provider with a credential the
> operator holds, not against a laptop's model server.**
>
> Drill: *a drill that plans a goal through the hosted provider and shows the
> plan was validated by the same closed schema before anything ran.*

## Status: BLOCKED

**P4 is BLOCKED — no eligible fresh inference route.** The freshness
safeguards are implemented and tested; a fresh hosted generation has not been
obtained, and nothing in this document claims otherwise.

| | |
| --- | --- |
| Milestone | P4 hosted-model-plane, blocked closeout |
| Blocked on | the provider (its published identifier is refused) and the operator (no eligible credential) |
| Fresh inference verified | **no** |
| Release decision | P4 stays open; no production-readiness claim is permitted |

The blocker summary, the verification snapshot and the reopening criteria are
in [the milestone record](#p4-blocked-milestone-record) below. The
investigation behind them is in
[Provider compatibility, checked on 2026-12-20](#provider-compatibility-checked-on-2026-12-20)
and in [Zero-cost alternatives that were checked](#zero-cost-alternatives-that-were-checked).

## What this is

A plan is the only artifact a model may author, so the model that authors it
does not change what a plan is. This slice points the agent's planner at a
provider on another network and keeps every rule that already applied:

- the answer is normalised by the same planner (`src/muse/model-planner.mjs`),
  so a step that names a tool this agent does not have is dropped rather than
  granted;
- the plan is validated by the same closed schema (`src/muse/plan.mjs`), and
  the plan that is recorded is the plan that was validated;
- the plan carries the digest of exactly those bytes
  (`planDigest`), so an operator can prove which plan a run was authorised
  against.

What is new is the provenance. A plan that came from here records the
provider, the model it claims to be, and `locality: 'remote'`.

## The pieces

| File | What it does |
| --- | --- |
| `src/muse/hosted-model-planner.mjs` | The planner over a hosted adapter. Refuses an adapter that is not `remote`, so a loopback model can never put `remote` into a record. |
| `src/hosted-provider.mjs` | The transport. Screens before sending, keeps the provider's status code, refuses a cached answer as a fresh generation, and keeps the provider's own refusal as a short sanitised label. |
| `src/hosted-model-drill.mjs` | The drill. Four offline controls against a stub provider, and the live call when an operator asks for one. |
| `src/hosted-model-cli.mjs` | The command line. Dispatches only with `--live` or `ETERNYX_HOSTED_LIVE=1`. |
| `test/hosted-model-planner.test.mjs` | The offline planner tests. |
| `test/hosted-model-drill.test.mjs` | The drill tests, including the cached-answer case. |
| `test/hosted-provider.test.mjs` | The transport tests, including the cache, timeout, credential and provider-refusal cases. |

## The drill

```bash
# The offline controls. No request leaves this machine.
node src/hosted-model-cli.mjs

# The live call. One request, one plan.
ETERNYX_HOSTED_LIVE=1 node src/hosted-model-cli.mjs --live
```

The offline controls are three answers from a stub provider:

1. an answer that is not a plan never becomes one;
2. an answer that names a tool this agent does not have loses that step;
3. an answer the closed schema accepts arrives with the digest of the plan
   that was validated.

The live call asks the real provider to plan `Add 12 and 25` and reports the
plan, its digest, the provider's status code and the model it claims to be.

## Freshness: a cached answer is not a call

A provider may answer a repeated request from a shared cache. That answer is a
real answer, but it is not a *fresh generation*, and a record that cannot tell
the difference would let an old reply be reported as a model call that just
happened.

The transport therefore reads the cache evidence from the response headers
(`x-cache`, `cf-cache-status`, `age`, and the `x-cache-date` of the entry) and
refuses a hit with `HOSTED_PROVIDER_CACHED_RESPONSE`. The drill records the
evidence in `call.cacheEvidence` and marks the call `cached: true`, so a cached
answer can never be reported as fresh hosted inference — by the drill, by the
release gate's `hostedCallVerified` and `hostedModelCallVerified` flags, or by
anything reading `status()`.

A caller that genuinely wants the cached answer may say so explicitly with
`requireFresh: false`. Nothing in this repository does.

When a fresh generation is asked for, the request also carries a unique request
id (`nonce: true`, used by the drill). The provider's own documentation says a
request may be answered from a shared cache and that a changed request is what
avoids it; the marker is added before the screen, so what is sent is what was
screened.

## When the provider refuses

A provider error keeps its status code and its own short reason, sanitised and
capped at 240 characters:

```json
{
  "lastHttpStatus": 400,
  "lastError": "HOSTED_PROVIDER_HTTP_ERROR",
  "lastErrorDetail": "Invalid model or alias: \"openai/gpt-6-luna:classic\". Must be a valid model name or alias."
}
```

The detail is a label for the operator. It is never treated as content, never
echoed into a plan, and it never contains the credential.

## Provider compatibility, checked on 2026-12-20

The configured provider is Pollinations' **Classic API**, and the configured
model is the one the provider itself publishes:

| Setting | Value | Where it comes from |
| --- | --- | --- |
| Base URL | `https://text.pollinations.ai/openai` | `DEFAULT_HOSTED_BASE_URL` in `src/hosted-provider.mjs` |
| Model | `openai-fast` | `DEFAULT_HOSTED_MODEL`, and the **only** entry in the provider's catalogue |
| Allow-listed host | `text.pollinations.ai` | `DEFAULT_HOSTED_HOSTS` |

The provider supports **model discovery**, and it was used rather than
guessed:

- `GET https://text.pollinations.ai/models` → one model, `openai-fast`,
  description *"GPT-6 Luna, no reasoning (Azure)"*, `tier: "anonymous"`,
  aliases `openai`, `gpt-oss`, `gpt-oss-20b`, `ovh-reasoning`;
- `GET https://text.pollinations.ai/openai/models` → the OpenAI-shaped list,
  `{"object":"list","data":[{"id":"openai-fast",…}]}`.

Every identifier that the provider itself names was then tried against the
Classic API, one request per 45 seconds so the anonymous rate limit (1 reply
per 45 s per network, 100 replies per day) never masked the result:

| Identifier tried | Source of the name | Result |
| --- | --- | --- |
| `openai-fast` | the catalogue's only id | `400 Invalid model or alias: "openai/gpt-6-luna:classic"` |
| `openai` | published alias | `400 Invalid model or alias: "openai/gpt-6-luna:classic"` |
| `gpt-oss`, `gpt-oss-20b`, `ovh-reasoning` | published aliases | `400 Invalid model or alias: "openai/gpt-6-luna:classic"` |
| `openai/gpt-6-luna` | the id in the provider's own error | `404 … isn't on the Classic API` |
| `openai/gpt-6-luna:classic` | the id in the provider's own error | `404 … isn't on the Classic API` |
| `gpt-6-luna`, `gpt-6-luna-classic` | the `model` field of the provider's own answer | `404 … isn't on the Classic API` |
| `nvidia/nemotron-3.5-lightning:classic` | the provider's registry entry marked *"Classic API only … Answer free Classic API requests"*, `paidOnly: false` | `404 … isn't on the Classic API` |
| `nvidia/nemotron-3.5-lightning`, `nemotron-3.5-lightning` | the same entry's public id and alias | `404 … isn't on the Classic API` |
| `gpt-5-nano`, `gpt-5.4-nano`, `gpt-5-nano-2025-08-07` | the provider's registry aliases | `404 … isn't on the Classic API` |
| no `model` field at all | — | `400 Invalid model or alias: "openai/gpt-6-luna:classic"` |

The same `400` came back on `POST /openai`, `POST /openai/chat/completions`,
`GET /openai?model=…&prompt=…` and `GET /openai/<prompt>`, so it is not a
method or path problem.

**Conclusion: the configured alias is not wrong, and no configuration change
can fix it.** The Classic API publishes exactly one model id and rejects every
one of its names with the provider's own resolution error; the id its alias
table resolves to (`openai/gpt-6-luna:classic`) is one the same API does not
carry. That is a defect in the provider's alias table, not in this client, and
the identifier that *would* work cannot be derived from anything the provider
publishes. The request shape is provably correct: the one body the provider
did serve came back as a valid OpenAI-shaped `chat.completion` — from its
shared cache, dated 2026-12-10, which is exactly the case the transport now
refuses.

### The provider's own registry says the same thing

The provider's public source was read to see which identifiers exist at all
(`shared/registry/text.ts` and `gen.pollinations.ai/src/text/availableModels.ts`):

- in that registry the alias `openai-fast` belongs to **`openai/gpt-5-nano`**,
  and `gpt-oss`, `gpt-oss-20b` and `ovh-reasoning` belong to
  **`openai/gpt-oss-20b`** — both marked `paidOnly: true`;
- the only Classic-specific entry is
  **`nvidia/nemotron-3.5-lightning:classic`** (`paidOnly: false`, described as
  *"Answer free Classic API requests"*), and the Classic API answers `404` for
  it as well;
- **`openai/gpt-6-luna:classic` — the id the live Classic resolver insists on —
  exists nowhere in the provider's registry.** A code search across the
  provider's repository for that string, and for the `gpt-6-luna-classic` name
  its own answers carry, returns nothing.

So the Classic API is not merely refusing a valid name: its alias table points
at a model the provider does not publish, and it disagrees with the provider's
own registry about what `openai-fast` is. The provider's public documentation
now covers only the keyed API (`gen.pollinations.ai`); the Classic text route
appears in no current document. The client stays configured as the provider's
catalogue describes it; the failure belongs to the provider.

### Zero-cost alternatives that were checked

Only routes that are legitimately free *and* reachable without an account were
eligible. The results:

| Candidate | Identity | Result | Why it is excluded |
| --- | --- | --- | --- |
| Pollinations Classic | `text.pollinations.ai` | `400` on every identifier | the provider rejects its own catalogue |
| Pollinations current API | `gen.pollinations.ai` | `401` without an `sk_` key | account key required, usage metered in pollen |
| GitHub Models | `models.github.ai` | `200 text/plain "OK"` for every path, including malformed bodies | the host answers everything with a placeholder; the Azure host `models.inference.ai.azure.com` does not resolve |
| AI Horde | `aihorde.net` | `202` accepted, `eligible_workers: 3`, `queue_position ≈ 1000`, `wait_time ≈ 1500 s` | no OpenAI-shaped endpoint exists (`/v1/chat/completions` → `404`); it needs an async prompt-and-poll protocol, which is a new transport, and a quarter-hour queue |
| Groq, OpenRouter, Hugging Face, Together, Cerebras, DeepInfra, Mistral, Fireworks, Chutes, SiliconFlow, Cohere, Z.ai, Moonshot | their official APIs | `401` (missing or invalid key) | an account key is required, which the gate's criterion wants and the zero-cost rule excludes |
| Airforce | `api.airforce` | `402 requires an active subscription or a positive balance` | paid |
| Venice | `api.venice.ai` | `402 Authentication required` (x402) | paid |
| SambaNova | `api.sambanova.ai` | model list readable, inference `401` | a key is required to infer |
| Local model servers | Ollama on loopback | reachable | P4 asks for a provider on another network |

Nothing was spent, no account was created, and no key was requested. The only
keyless, genuinely free, OpenAI-shaped route this repository has is the one the
provider is currently refusing to serve.

## Closing P4 from the operator side

The gate needs *a provider with a credential the operator holds*. That is an
operator's boundary to close, and it needs no code change: the transport, the
drill, the preview runtime and the release gate all read the same four
variables.

| Variable | Meaning | Default |
| --- | --- | --- |
| `ETERNYX_HOSTED_BASE_URL` | the OpenAI-shaped endpoint | `https://text.pollinations.ai/openai` |
| `ETERNYX_HOSTED_MODEL` | the model id the provider publishes | `openai-fast` |
| `ETERNYX_HOSTED_ALLOWED_HOSTS` | comma-separated hosts the transport may reach | `text.pollinations.ai` |
| `ETERNYX_HOSTED_API_KEY` | the operator-held credential, used for the request and dropped | none (anonymous tier) |

```bash
# The operator's provider, with the operator's key.
export ETERNYX_HOSTED_BASE_URL="https://gen.pollinations.ai/v1/chat/completions"
export ETERNYX_HOSTED_MODEL="openai/gpt-6-luna"
export ETERNYX_HOSTED_ALLOWED_HOSTS="gen.pollinations.ai"
export ETERNYX_HOSTED_API_KEY="…"

# The drill, on the real provider.
node src/hosted-model-cli.mjs --live

# The release gate, on the same provider.
ETERNYX_HOSTED_LIVE=1 npm run accept:release-local
```

Three things hold no matter which provider is chosen:

- **the host must be allow-listed.** A base URL whose host is not in
  `ETERNYX_HOSTED_ALLOWED_HOSTS` is refused with
  `HOSTED_PROVIDER_HOST_NOT_ALLOWED`; the transport cannot be pointed
  anywhere by its input;
- **the key is never printed, written or logged.** It is read from the
  environment, used for the request, and dropped;
- **a cached answer is still refused.** `requireFresh` and the cache-evidence
  check apply to every provider, so a provider that answers from a shared
  cache cannot be recorded as a fresh call.

Publisher-qualified model ids (`openai/gpt-6-luna`) are accepted: a model id
is a name inside a JSON body, and the publisher segment is part of the name.

## The credential truth

The drill reports the credential it used, and the two are different claims:

| `credential.source` | What it means |
| --- | --- |
| `operator-held-key` | The request carried a key the operator holds (`ETERNYX_HOSTED_API_KEY`). |
| `provider-anonymous-tier` | No key was configured, so the provider served its anonymous tier. |

An anonymous-tier call is a real call, and it is not the same thing as a call
against a provider the operator holds a credential for. The drill never writes
a key anywhere: the key is read from the environment, used for the request,
and dropped.

## Running the agent on a hosted model

The preview runtime can plan on the hosted provider:

```bash
ETERNYX_PREVIEW_HOSTED_PLANNING=1 npm run preview
```

The session then reports `planningLocality: 'remote'` and the model it is
planning on, so the operator and the person at the keyboard both know that a
goal left the machine. The switch is off by default.

## P4 blocked milestone record

Recorded as a formally evidenced **BLOCKED** milestone. The freshness work is
done and tested; the gate is not closed, and this record does not substitute
for a successful hosted inference.

### Blockers

| Blocker | Detail |
| --- | --- |
| **Provider** | The anonymous provider's published model identifier is refused. The live anonymous-tier request returns `HTTP 400` — `Invalid model or alias: "openai/gpt-6-luna:classic". Must be a valid model name or alias.` The provider's reported registry does not resolve the published alias, and every other identifier the provider names answers `404 … isn't on the Classic API`. **No successful fresh inference response was obtained.** |
| **Credential** | The other free-tier routes that were investigated require an operator-held account credential. No eligible credential was available under the current constraints, none was requested, and none was used. |
| **Release decision** | P4 remains **BLOCKED**. The freshness safeguards are not a substitute for a successful hosted call, and no production-readiness claim is permitted. |

### Verification snapshot

Reproduced in this session on the working tree, and classified by what kind of
evidence each line is:

| Evidence | Result | Class |
| --- | --- | --- |
| Full test suite (`npm test`) | 3,113 tests; 3,097 passed; 0 failed; 16 skipped | test evidence — run |
| Local release acceptance (`npm run accept:release-local`) | exit 0; 126 checks; 0 failed; 11 skipped | test evidence — run |
| `productionReady` | `false` | test evidence — run |
| `hostedCallVerified` | `false` | test evidence — run |
| `hostedModelCallVerified` | `false` | test evidence — run |
| Release leg `a-goal-is-planned-by-a-hosted-model-and-the-plan-is-validated` | `skipped` — *"No operator asked for a live hosted model call"* | test evidence — run |
| Live anonymous-tier drill (`node src/hosted-model-cli.mjs --live`) | `status: failed`; `HTTP 400`; `cached: false`; `HOSTED_PROVIDER_HTTP_ERROR` | provider-side observation — run |
| Provider error text | `Invalid model or alias: "openai/gpt-6-luna:classic"` | provider-side observation — run |
| Credential used by that call | `held: false`, `source: provider-anonymous-tier` | provider-side observation — run |
| Repository-wide scan for `requireFresh: false` in `src/` | 0 occurrences | source inspection |
| The drill pins `requireFresh: true` (`src/hosted-model-drill.mjs`) | confirmed | source inspection |
| `src/openai-compatible-transport.mjs` enforces IPv4 loopback hosts (`INVALID_HOST` otherwise) | confirmed | source inspection |
| `src/openrouter-mock-transport.mjs` is offline (`mode: "mock-only"`, `externalDispatch: false`) | confirmed | source inspection |
| Provider-bound network inference goes through `src/hosted-provider.mjs` | confirmed | source inspection |
| Operator configuration path documented: `ETERNYX_HOSTED_BASE_URL`, `ETERNYX_HOSTED_MODEL`, `ETERNYX_HOSTED_ALLOWED_HOSTS`, `ETERNYX_HOSTED_API_KEY` | documented | source inspection |

The provider's own catalogue, registry and error text were read and observed
directly; no provider capability is asserted here beyond what those responses
show, and nothing was independently verified on the provider's side.

### No-spend and no-production statement

No provider account was created, no credential was requested or used, no paid
service or infrastructure was engaged, and no expenditure of any kind was
incurred. No production infrastructure was contacted or changed, no database
state was modified, no release-gate behaviour was changed, and no deployment,
commit, push or merge was performed for this record. The provider calls in the
snapshot above were made against the provider's own anonymous free tier.

### Reopening criteria

P4 may be reopened only when **all** of the following hold:

1. a supported provider endpoint is identified;
2. the operator explicitly supplies, or authorizes the use of, an eligible
   credential;
3. the provider returns a genuinely fresh inference response;
4. freshness evidence is captured and cached responses are rejected;
5. the release gate verifies the successful hosted call **without** weakening
   any existing safeguard — `requireFresh` stays on, the cache refusal stays
   in force, and the host allow-list still holds;
6. the resulting evidence is reviewed before any production-readiness decision.

Any spending, account creation, credential procurement or paid infrastructure
requires separate, explicit authorization.

## What this does not close

This slice does not close P4. The gate asks for a provider *with a credential
the operator holds*, and the credential is the part that is still missing: the
live call in this environment runs on the provider's anonymous free tier,
whose quota, identity and terms are the provider's and are not verified
here. A credential cannot be written into the repository, so this boundary is
an operator's to close, not this code's.

As of 2026-12-20 there is a second, external blocker in front of that one:
the provider's Classic API rejects every identifier it publishes, so the live
call fails before it can reach a model at all. No change in this repository
can make that call succeed, and the drill reports it as the failure it is.

It also does not close:

- **that the plan is right.** A plan that passed the closed schema is a
  *shape*. It says the model proposed steps this agent can express. It says
  nothing about whether the steps are the ones a person wanted, and the
  digest proves which plan was authorised, not that it was a good plan.
- **anything about the provider.** The client cannot attest what the provider
  retains, logs or trains on, nor its uptime, terms or data handling.
- **that planning is the right surface for a hosted model.** The hosted
  planner is pointed at the agent's planner, whose plan is the closed plan
  schema. The separate mission planner (`src/planner.mjs`) still runs on the
  local model, and this slice does not change that.
- **the local path.** Nothing here replaces the offline model; a deployment
  that must not send a goal off the machine keeps `planningLocality: 'local'`.
- **that a hosted model answers at all.** A provider can be unreachable, out of
  quota, or refusing for reasons of its own. The transport reports the refusal
  and stops; it does not retry, fall back to another provider, or quietly
  downgrade to the local model. A refused call is a failed call.
