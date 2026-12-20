# The hosted model plane

P4 · A real model.

> **Planning and chat run against a chosen provider with a credential the
> operator holds, not against a laptop's model server.**
>
> Drill: *a drill that plans a goal through the hosted provider and shows the
> plan was validated by the same closed schema before anything ran.*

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

## What this does not close

This slice does not close P4. The gate asks for a provider *with a credential
the operator holds*, and the credential is the part that is still missing: the
live call in this environment runs on the provider's anonymous free tier,
whose quota, identity and terms are the provider's and are not verified
here. A credential cannot be written into the repository, so this boundary is
an operator's to close, not this code's.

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
