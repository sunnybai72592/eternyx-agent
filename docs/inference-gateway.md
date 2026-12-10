# The governed inference gateway

Everything above the model layer in this repository can already reason, remember, reflect, decide and act under a reviewed mandate. None of it can ask a real model for anything. The model layer is three shapes of mock: a scripted fixture, a fixed synthetic provider envelope and a loopback-only local server. That is correct while nothing is dispatched. It becomes a lie the moment a hosted model is registered, because a mock has no cost, no quota, no locality and no failure mode.

`src/inference-gateway.mjs` is the control point a real provider has to pass through. It is built so that the interesting properties are executable offline, on a laptop, with no provider account.

## What the gateway owns

**A transport is registered once, with a pinned digest.** A transport is `{id, provider, model, digest, locality, costMicroUsd, adapter}`. The digest is a required 64-character hex string, so a call can never quietly run against a different model than the one that was reviewed. Registering the same id twice is refused.

**Data locality is decided by the request, not by the transport.** Every request declares a sensitivity of `public`, `internal` or `sensitive`. A `sensitive` request never reaches a `remote` transport, no matter what the caller asked for, and the refusal is recorded as a call with `state: 'refused'` and reason `SENSITIVITY_EXCEEDS_LOCALITY` rather than vanishing.

**Money is bounded outside the model.** The gateway holds a daily ceiling as an operator constant. It also holds the registered cost of each transport. A request may not understate its own cost (`CALL_COST_UNDERSTATED`) or overstate it (`CALL_COST_OVERSTATED`), and a call that would cross the daily ceiling is refused before the transport is touched (`DAILY_BUDGET_EXCEEDED`). The spend is settled from the transport's own reported usage after the call.

**Every call is in a hash-chained log.** The log records request and response *digests*, never content, so a prompt or an answer never lands in the store. `verify()` recomputes the chain and fails closed at the first broken payload digest, broken link or broken head.

**A purpose is bound to one transport, explicitly.** `route('research', 'remote-1')` is the only way work reaches a provider. The gateway never guesses which provider should answer which kind of work, and a purpose may not be silently re-pointed at a second transport (`ROUTE_ALREADY_BOUND`).

## What it does not do

It does not own a wire format. A transport is anything with a `complete(request)` method that returns a neutral turn, exactly as the agent loop already expects. It does not retry, fall back to another provider, or share context between calls. It does not touch the network by itself: the adapter is trusted operator code supplied at registration.

## Operator surface

```
node src/inference-gateway-cli.mjs status
node src/inference-gateway-cli.mjs calls [limit]
node src/inference-gateway-cli.mjs events [limit]
node src/inference-gateway-cli.mjs verify
```

The path comes from `ETERNYX_INFERENCE_GATEWAY_PATH`. The CLI only reads. Registering a transport, binding a route, changing a ceiling and disabling a transport are reviewed actions taken by the runtime, not by a shell.

## Release gate

`real-model-inference-under-governed-quota` in `src/release-acceptance.mjs` proves the four properties that make the gateway meaningful:

- a request with no route cannot be dispatched at all;
- sensitive work is refused by a remote transport, and the refusal is on the record;
- a caller cannot understate the cost of its own call;
- the daily ceiling stops the call before the transport is reached, and the refused call is still counted.

The gate runs entirely offline. It does not contact a provider, and it does not claim that a hosted model was exercised.
