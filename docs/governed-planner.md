# The governed planner

The long-horizon runtime holds an objective open across steps and across process
deaths. Until Phase P the thing that decided what to do next was a function
supplied by the caller, which meant the caller had to contain the policy of the
run. `src/governed-planner.mjs` is that decision made by a model, and the model
call goes through the same gates as every other model call in the system.

## What the planner is allowed to do

The planner proposes the next step or it stops. It never declares that an
objective is complete. The verifier owns that verdict and the runtime commits
it, exactly as before. This is the same split the runner had when the planner
was a function; the difference is where the proposal comes from and what is
recorded when it arrives.

A proposal is one JSON object and nothing else:

```
{"action":"step","objective":"<what the next step should do>"}
{"action":"step","objective":"<what the next step should do>","tool":"<tool name>","arguments":{...}}
{"action":"stop","reason":"<why no further step is possible>"}
```

Anything else is refused. A response that is prose, a response that is a JSON
array, a response with unknown keys, a response whose objective is empty or
oversized, and a response whose `tool` is present without `arguments` or the
other way round are all refused with `INVALID_PLANNER_RESPONSE`. The planner
does not repair a bad answer and does not guess at what it meant.

## The gates the planner call passes through

The planner never calls a model directly. It calls the governed inference
gateway, which means every plan it produces carries:

- a routed transport for the `planning` purpose, so there is a named provider,
  model, digest and locality behind every answer;
- a stated sensitivity, so a remote transport cannot be used for sensitive
  planning (`SENSITIVITY_EXCEEDS_LOCALITY`);
- a daily ceiling, so a run cannot spend the budget out from under the operator
  (`DAILY_BUDGET_EXCEEDED`);
- a recorded cost, read from the transport's own registration rather than
  supplied by the caller;
- a hash-chained call entry that recomputes afterwards.

The planner also carries its own call bound, `maxCalls`, so a loop that keeps
asking the planner cannot ask forever. When the bound is reached the planner
returns `{kind:'stop',reason:'PLANNER_CALL_LIMIT'}` rather than calling again.

## The observations the planner sees

The runtime records what each step produced. Those receipts are content from
outside the trust root, so they are screened before the planner sees them, and
the planner uses the governed context rather than a raw concatenation. A
receipt that is withheld contributes its count and its reason to the prompt and
never its bytes, and the number of withheld observations travels in the plan
record. The planner cannot be steered by a tool result that was quarantined.

## The tool the planner names

A planner may ask for a tool, but only from the list the operator allowed.
A proposed tool outside that list stops the run with
`PLANNER_TOOL_NOT_ALLOWED` rather than being attempted. When the operator
supplies a `validateTool` function, the proposed arguments are validated
before the plan is returned, and a rejected argument set stops the run with
`PLANNER_TOOL_INPUT_REJECTED`. The planner proposes; the tool surface and the
authoriser still decide what actually executes.

## Bridging a local model

`createJsonTransportAdapter({generate, parse})` bridges a local model into the
gateway. The gateway asks for a completion with a payload and a token bound,
the adapter calls the local generator, and the planner receives JSON. The
adapter is what an operator registers as a transport when a local model is
installed; it performs no screening of its own, because screening happens at
the boundary before the model sees the content.

## The operator surface

`node src/governed-planner-cli.mjs rehearse` runs the planner against a local
fixture transport and prints the plan it produced. It touches no network and
no operator store.

`node src/governed-planner-cli.mjs plan` asks the planner for one step using
the routed `planning` transport in `ETERNYX_INFERENCE_GATEWAY_PATH`, with the
objective in `ETERNYX_PLANNER_OBJECTIVE`. That call is recorded in the
gateway like any other.

The release gate records the check as `model-planner-drives-the-long-horizon-run`.

## What this does not close

The gate proves that the planner routes through the gateway, that it refuses a
tool it was not given and a response that is not a plan, and that it can drive
a long-horizon run to a verdict the verifier owns. It does not prove that the
model behind the transport is capable, that the plan it proposes is a good
plan, that the chosen transport is the right one for the work, or that the
screening of the receipts it reads is complete. The offline gate runs against
a fixture transport, so no hosted model and no network was exercised. The
planner still cannot verify its own work, and the objective still requires an
external verifier to be believed.
