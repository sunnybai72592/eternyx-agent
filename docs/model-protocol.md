# Model protocol and tool-calling transport

This is the first part of the agent to exist. Before it, the only model the repository could reach was a planner: it received one prompt, returned one JSON object, and that object was a proposal for a human to approve. A planner cannot act. This document describes the layer that lets a model *propose an action that is then actually executed*, without ever letting the model widen its own scope.

## The rule this layer exists to enforce

**The model may propose. The runtime decides.**

A model response is untrusted data. It can propose a tool call. It cannot define a tool, grant itself one, widen the scope of one it was given, or decide that a call succeeded. Each of those decisions is made by code that the model cannot reach.

## Modules

| Module | Role |
| --- | --- |
| `src/model-protocol.mjs` | Provider-neutral envelope: messages, tool definitions, tool calls, tool results. No provider shape leaks in. |
| `src/ollama-transport.mjs` | Loopback Ollama transport using the native `/api/chat` `tool_calls` shape. |
| `src/openai-compatible-transport.mjs` | Loopback OpenAI-compatible `/v1/chat/completions` transport, for vLLM, LM Studio and llama.cpp. |
| `src/agent-authorization.mjs` | Sentinel-backed per-step authorizer. A proposal becomes a one-use grant, or it does not happen. |
| `src/agent-loop.mjs` | The propose/validate/authorize/execute/verify loop. |

`src/core.mjs` gained three additive exports: `toolCatalog()`, `toolInputValid()` and `runVerifiedTool()`. The registry stays private; a caller can read what tools exist and what shape their input takes, and can still not introduce a program, an argument or a path.

## The order of gates

Each arrow below is a real gate, and they run in this order on every single call:

```
model proposes  ->  registry validates arguments  ->  sentinel authorizes  ->  registry runs  ->  registry verifies
```

The ordering matters. Argument validation runs **before** authorization, so a malformed proposal cannot consume a grant. A refused proposal is a normal recorded outcome: the model is told the call was refused and may try something else, and it never escalates. The loop does not retry a failed call on the model's behalf.

## The `format:'json'` trap

This is worth stating separately because it is silent and it disables the entire feature.

Ollama's `format:'json'` and its native `tools` array are mutually exclusive in effect. When `format:'json'` is requested, Ollama returns the tool call as **JSON text inside the message content** rather than in a native `tool_calls` array. A transport that requests both gets a response that looks plausible and contains no structured call.

`src/ollama-transport.mjs` therefore omits `format` whenever tools are offered, and sets `format:'json'` only when no tools are offered. `test/agent-transport.test.mjs` asserts both branches, so a regression here cannot pass CI silently.

This is also why the tool-calling transport is a **separate module** from `src/ollama.mjs`. The existing planner adapter explicitly rejects any response containing `tool_calls`, because a planner is only permitted to propose. Keeping the two apart means the planner path cannot silently acquire the ability to execute.

## Tool name grammar

A registered tool identifier may be dotted (`text.find`, `data.columnTotals`) but may never contain a path separator, a space or a shell metacharacter. The pattern also rejects `..`. The grammar check constrains only the *shape* of a name; whether a name is actually registered is answered separately by the registry, so a grammatically valid but unregistered name such as `sh` is still refused at authorization.

## Provider portability

The protocol is deliberately not Ollama-shaped. The same agent loop runs against either transport with no change:

```sh
# Native Ollama tool calls
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=qwen2.5:1.5b npm run agent -- "objective"

# OpenAI-compatible server (vLLM, LM Studio, llama.cpp)
ETERNYX_LOCAL_MODEL=1 ETERNYX_AGENT_TRANSPORT=openai \
  ETERNYX_MODEL=local-model ETERNYX_MODEL_PORT=8080 \
  npm run agent -- "objective"
```

The OpenAI-compatible transport is **loopback-only by construction**: the host must match `127.x.x.x`, the path must be under `/v1/`, there are no redirects, no proxy environment is consulted, and the response is byte-bounded. A transport that needs real credentials is a different and separately audited component.

## What this does not establish

- The model is still a **local** model. There is no cloud provider in this path and no paid inference.
- There is **no streaming**. The protocol envelope could carry it, but the transports request a single complete response.
- The agent can only call the five **deterministic local tools**. It has no filesystem, no network and no credentials. That capability boundary is the next layer, not this one.
- The default authorizer automatically creates and consumes local sentinel grants for valid calls; this is not a per-call human approval. Unattended operation under an authenticated policy budget is a later layer.
- Tool results are returned to the model as text, but the **authoritative** structured result is the receipt held by the runtime. The model's prose is never treated as evidence.

## Running it

```sh
npm test                                  # 1476 tests, synthetic transports
ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=qwen2.5:1.5b \
  node --test test/agent-live-model.test.mjs   # live acceptance, opt-in
```

The live acceptance is opt-in because it needs an already-installed local model and is not deterministic in the way the synthetic tests are. It is the evidence that the path works against a **real** model rather than only against a scripted transport: the model must genuinely call `text.find`, the runtime must execute it, and the verified receipt must report a count of 2 for a text containing two whales.

## Agent Core Reliability 1.0

Protocol v2 preserves assistant calls with their arguments and correlated tool results. Requests reject orphan, mismatched, duplicate or incomplete histories. Both local transports serialize the complete assistant turn; Ollama uses native function objects and tool names, while OpenAI-compatible uses call IDs and stringified arguments. Missing OpenAI call IDs fail closed. No actual external provider compatibility is asserted (including provider-specific name grammar). The loop snapshots bounded JSON output, rejects replayed IDs across turns before any batch execution, limits total proposed calls (32 default, 64 maximum), permits a trusted narrower tool catalog and checks exact authorization bindings and grant reuse. New IDs with repeated arguments are not deduplicated; this is in-memory per-run replay protection, not durable exactly-once execution. The default five local tools remain unchanged. Status completed refers only to conversation completion. objectiveVerified is always false; receipts verify individual deterministic actions, never whole-objective fulfillment. No cloud transport, user session binding, real spending, scheduler, new tools or deployment. Existing protocol tests and wire fixtures are updated only for the new stricter history/replay contracts.
