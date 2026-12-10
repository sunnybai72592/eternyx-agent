# The governed planner, driven by a real model

Phase X closes the second of the six consolidation objectives: the runtime
could govern a planner, but the planner had never been asked anything.

## The gap

Every run of the governed planner until now was driven by a fixture — a
scripted response that was already the answer. That proved the plumbing: the
routing, the sensitivity check, the daily ceiling, the recorded cost, the
hash-chained call record, the tool allowlist. It proved nothing about the
model, because the model was never in the loop.

The local model acceptance (`src/local-model-acceptance.mjs`) did run a real
model, but it checked the model's *answer* against a fixed list of expected
arithmetic. It never drove the planner, never let the model choose a tool,
and never let the runtime's own gates rule on what the model proposed.

Two real blockers were found the first time a real model was actually put
behind the planner, and both were the runtime's fault rather than the
model's:

**The planner did not tell the model what the tools look like.** The planner
payload listed the objective, the criteria and the observations, but a model
that is asked to name a tool and its arguments cannot guess the argument
names. The proposal was refused by the validator for a reason that had
nothing to do with the model's reasoning. The planner now carries the
registry's own `toolCatalog()` entries — name, description and input
schema — filtered to the tools the operator allowed for that planner. The
catalog introduces nothing new: it is the registry's description of tools
that already existed.

**The planner refused a step that did not restate the objective.** A small
model asked for one JSON object frequently names the tool and its arguments
and omits the restatement of the objective. The schema demanded the
restatement, so a perfectly good proposal was rejected on a technicality.
A step may now leave the objective out, and it then inherits the objective
it was asked about. The plan says which of the two happened (`objectiveStated`),
so an operator can see that the wording was derived rather than proposed.

## The mechanism

`src/real-model-planner.mjs` runs the governed planner against a real model
on IPv4 loopback and lets the answer be wrong.

**The model is pinned.** The transport reads the digest the operator's own
server reports for the named model, and it reads it again after the call. A
model that was swapped mid-run fails the run rather than passing it.

**The model proposes; the runtime decides.** The proposal is validated by
the registry, run behind the verifier, and judged by the objective verifier
with the tool-evidence adjudicator. The model cannot declare the objective
met, and it cannot name a tool the operator did not allow.

**The mission is one mission.** The run uses the canonical mission id, the
mission's own ledger is opened and reserved before the model is asked
anything, the gateway settles that ledger, the two books are joined by
`reconcileMissionCost` in integer micro-USD, and every audit event carries
the mission id on the chain's first-class column.

**The mission is small on purpose.** One reviewed criterion, one registered
tool, and integers that have a right answer. A bigger mission would show off
the model; it would not show that the model can drive the runtime.

The run needs an operator's confirmation, because it reaches a model server,
and it needs the model to be named, because a model that is not pinned cannot
be reviewed:

```
ETERNYX_ACCEPT_REAL_MODEL=I_CONFIRM_OFFLINE_REAL_MODEL_RUN \
ETERNYX_MODEL=qwen2.5:1.5b npm run real-model -- --confirm
```

Without the confirmation the run is refused with `REAL_MODEL_NOT_CONFIRMED`
rather than quietly skipped, so a script that expects a real model cannot
silently get a fixture.

## The release gate

`src/release-acceptance.mjs` records the check as
`governed-planner-runs-a-real-local-model`. It is **skipped** unless the
operator sets `ETERNYX_LOCAL_MODEL=1`,
`ETERNYX_ACCEPT_REAL_MODEL=I_CONFIRM_OFFLINE_REAL_MODEL_RUN` and
`ETERNYX_MODEL`. A skipped check is reported as skipped, never as passed.

## The recorded run

On the development host, with `qwen2.5:1.5b` and digest
`65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b`:

- the planner proposed `math.sum` with `{values: [12, 25, 8, -5]}`;
- the tool ran behind the registry and the receipt verified, output
  `{sum: 40}`;
- the objective verifier returned `verified`;
- the mission's books joined exactly (0 == 0 micro-USD — a local model
  costs compute, not provider money);
- the audit chain recomputed with two entries for the mission.

This was a loopback run against a model server on this machine. It is not a
hosted provider, not a public network and not an external action, and the
report says `hostedModelUsed: false` and `externalActions: false`.

## What this does not close

A local model on loopback is not a hosted model: no cloud provider, no
public network, no quota, no rate limit, no provider failure mode and no
model-update drift is exercised here. The run proves that a real model can
drive the planner and that the runtime's gates rule on what it says; it does
not prove the runtime survives a provider outage, a provider that bills in
another currency, or a provider that returns a refusal instead of an
answer. The mission is one arithmetic sum, so nothing here shows that a real
model can plan a multi-step graph, recover from a failed step or respect a
stopping rule it did not itself invent. The digest pins the weights but
nothing verifies the weights' integrity or provenance. The local model is
allowed to reach only the tools on its allowlist and only the run's own
mission, but the tools themselves are still the deterministic local tools:
no real side effect has been caused by anything a model said. And the
release gate leg is skipped by default, so CI never exercises a real model —
the evidence here is the recorded run above, not a green pipeline.
