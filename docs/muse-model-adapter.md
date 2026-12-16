# Muse model adapter

Status: **milestone 7 of 7.** The gateway seam can now be plugged into a real
model provider through a provider-neutral HTTP adapter. The adapter names no
provider, no endpoint and no credential, and nothing in this repository calls a
provider.

## What it does

`src/muse/gateway-adapter.mjs` exports `createHttpGatewayAdapter`. It makes
one HTTP POST to an operator-supplied endpoint, reads the response as a
stream, meters it against the gateway's budgets, and hands the text to an
operator-supplied parser that returns a plan.

The operator supplies four things:

```
endpoint       where to POST (https, or loopback http for rehearsal)
credential     the secret to send, resolved at call time
buildRequest   (planner request) -> { body, headers }
parsePlan      (provider text) -> plan
```

`buildRequest` and `parsePlan` are the two functions that make a provider's
shape the operator's problem rather than this repository's. The adapter knows
how to make a request and how to read an answer; it does not know how any
provider encodes a prompt or how any provider's answer becomes steps.

## The rules

1. **The endpoint is operator-supplied.** It must be `https:`. A plaintext
   endpoint is refused with `GATEWAY_ENDPOINT_DENIED` unless it is a loopback
   address, which is the rehearsal case. No provider name, URL or path is
   baked into the module.
2. **The credential is the operator's.** It may be a function, so it can be
   read from a keyring or an environment at call time and never handed to this
   module as a stored copy. It is sent to that endpoint in one header with one
   scheme. It never appears in a plan, a thread, a receipt or an error
   message.
3. **The provider's answer is untrusted.** The text goes through the
   operator's parser and the result is re-validated against the closed plan
   schema by the gateway, so a provider cannot smuggle in a step kind, a tool,
   a capability or an input. A plan that breaks the schema is refused with the
   schema's own code (`INVALID_PLAN_TERMINAL`, `INVALID_PLAN_STEP`, …) before
   a step can run.
4. **The response is metered.** Every chunk is counted against the gateway's
   byte budget, and every decoded delta is streamed to the gateway's listener.
   The gateway holds a hard call budget (`maxCalls`) and a byte budget
   (`maxBytes`); an attempt is counted even when the adapter throws, and an
   overrun is refused with `MODEL_GATEWAY_BYTES_EXHAUSTED` before the rest of
   the stream is read. The adapter has its own response limit as well
   (`GATEWAY_RESPONSE_TOO_LARGE`), so a single oversized answer is refused
   even inside a generous budget.

## Refusals

| Code | Meaning |
| --- | --- |
| `INVALID_GATEWAY_ADAPTER` | The configuration is not one the adapter can keep. |
| `GATEWAY_ENDPOINT_DENIED` | The endpoint is not HTTPS (outside loopback). |
| `GATEWAY_CREDENTIAL_UNAVAILABLE` | The operator's credential did not resolve. |
| `GATEWAY_REQUEST_TOO_LARGE` | The request body is past the adapter's limit. |
| `GATEWAY_PROVIDER_UNREACHABLE` | The endpoint could not be reached. |
| `GATEWAY_PROVIDER_ERROR` | The endpoint answered with a non-2xx status. |
| `GATEWAY_PROVIDER_STREAM_INVALID` | The response was not a readable stream. |
| `GATEWAY_PROVIDER_STREAM_FAILED` | The stream failed mid-read. |
| `GATEWAY_RESPONSE_TOO_LARGE` | The answer is past the adapter's limit. |
| `GATEWAY_PROVIDER_EMPTY` | The provider answered with no text. |
| `GATEWAY_PLAN_INVALID` | The parser did not return a plan object. |
| `MODEL_GATEWAY_BYTES_EXHAUSTED` | The gateway's byte budget is spent. |

## Run it

```sh
npm test -- test/muse-gateway-adapter.test.mjs test/muse-gateway.test.mjs
```

The tests drive the adapter with an injected transport, so they make no
network call and hold no credential.

## What this does not close

- **No provider.** This slice names none and calls none. Choosing a provider,
  holding its credential and mapping its answer onto the plan schema are
  operator decisions this repository does not make.
- **Transport, not a client.** One POST, one credential header, one scheme.
  There is no retry, no backoff, no circuit breaker, no provider-specific
  error mapping, no prompt template and no tool-calling wire format. A
  provider that wants a different scheme, a body-signed request or a rotating
  token needs a different adapter, not a change here.
- **The parser is the operator's.** `parsePlan` is trusted to be well-formed
  and is not sandboxed; the gateway re-validates the result, but a parser that
  builds a valid plan from provider text still decides what that plan says.
- **No cost accounting.** The byte budget bounds bytes, not money. A provider
  that bills per token has no token count here; the byte meter is an upper
  bound on the answer, not on the bill.
- **The request body is whatever `buildRequest` returns.** There is no
  redaction pass over the planner request, so an operator's builder is
  responsible for not putting more in the request than the provider needs.
- **No streaming into the plan.** The adapter streams the provider's *text* to
  the gateway's listener; it does not stream partial plan steps. A step is
  still planned, validated and then run as a whole.
- **The gate uses an injected transport.** The release leg
  `a-muse-model-adapter-is-provider-neutral-and-budgeted` proves the adapter's
  rules with a fake transport, so `networkCalls: 0` and `modelCalls: 0` remain
  true for the gate itself.
