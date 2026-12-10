# The reflection loop

A run ends. The system knows what it did: the turns, the receipts, the refusals, the verdict. Before the reflection loop existed, that knowledge went nowhere. The loop reported a status and stopped, and the next run started from nothing.

`src/reflection-loop.mjs` is a critique of a finished run, produced by reading the recorded evidence and nothing else.

```
run -> reflect -> critique (+ lesson, only if verified)
```

## What it answers

**1. What actually happened?** The failures are separated by *why* they happened, because "refused" and "errored" call for different fixes.

| Finding | Severity | Meaning |
| --- | --- | --- |
| `TOOL_REFUSED` | `critical` | The sentinel denied the call. A governance outcome, not a technical one. |
| `TOOL_FAILED` | `warning` | The tool errored. A technical failure that was recorded and not retried. |
| `REPEATED_REFUSAL` | `warning` | The same tool was refused more than once. The first refusal is information; the third is a pattern. |
| `REFUSAL_PRESSURE` | `warning` | Most of the run was refusals. The agent is being asked for something it is not permitted to do. |
| `OBJECTIVE_NOT_VERIFIED` | `critical` | The reviewed criteria were not met. |
| `OBJECTIVE_NOT_ESTABLISHED` | `warning` | The evidence was not enough to settle the criteria. Neither met nor unmet. |
| `OBJECTIVE_NEVER_ADJUDICATED` | `note` | The run completed with no verifier, so nothing was checked against it. |
| `NO_TOOL_EVIDENCE` | `note` | The run completed with no receipts, so it asserted a result without evidence for it. |
| `COMPLETED_WITH_REFUSALS` | `note` | The run completed while carrying refusals. The completion does not hide them. |
| `STEP_LIMIT_REACHED`, `CALL_LIMIT_REACHED`, `DUPLICATE_TOOL_CALL_ID`, `TRANSPORT_FAILED`, `EMPTY_FINAL_ANSWER` | `critical` | The run stopped for a structural reason. |

A run that computed the *wrong answer cleanly* has no failed tool call to point at. The only thing that says it went wrong is that the reviewed criteria were not met, and `OBJECTIVE_NOT_VERIFIED` is the finding that says it.

## What may be claimed

This is the part that makes the loop worth having.

A **lesson** is a claim that something worked. A lesson may only be drawn from a run whose objective was **verified** against reviewed criteria. An unverified run produces a critique and no lesson at all.

| Run | `outcome` | `claimable` | `lessons` |
| --- | --- | --- | --- |
| Verified against its criteria | `verified` | `true` | yes |
| Criteria not met | `not_verified` | `false` | none |
| Evidence could not settle the criteria | `insufficient_evidence` | `false` | none |
| Finished with no verifier | `unverified_run` | `false` | none |
| Did not finish | `incomplete` / `failed` | `false` | none |

Without this rule, every finished run looks like a success and the system learns to expect success. The refusal to claim is the point.

## What might be worth trying

A reflection may propose a **governed policy candidate**, but only from real paired observations, and only through `src/policy-artifacts.mjs`. The caller supplies the summary from `src/learning-history.mjs` — `paired`, `candidateWins`, `candidateLosses`, `baselineErrorPaired`, `candidateErrorPaired`, `summaryHash` — and the policy gate decides whether the candidate is worth keeping.

A single reflection is not paired evidence. The reflection loop therefore refuses to manufacture the metrics the gate needs, and it cannot activate anything: activation still needs the exact typed confirmation `APPROVE <reviewHash>` over the candidate's own manifest.

The reflection may also be filed in the semantic store (`src/semantic-memory.mjs`) as an `incident` note, so a later run can recall what was learned. Filing is not promotion.

## Three properties that are deliberate

**It is local and deterministic.** No model is consulted. The same run always produces the same reflection, and the reflection body is hashed. `verifyReflection()` recomputes the hash from the body, so a reflection edited after the fact no longer verifies.

**It reads only what the run recorded.** It never re-runs a tool, never contacts anything, and never asserts a fact that is not in the run. `modelUsed` is always `false` and `externalActions` is always `false`.

**It cannot promote itself.** The output is a critique, a lesson and at most a candidate. Anything that changes behaviour goes through the versioned policy registry and an operator's typed review.

## The CLI

```
node src/reflection-cli.mjs reflect --run <run.json>
node src/reflection-cli.mjs verify  --report <report.json>
node src/reflection-cli.mjs propose --run <run.json> --summary <summary.json> --payload <payload.json>
```

`propose` writes a candidate to the registry at `ETERNYX_POLICY_ARTIFACTS_PATH`. It does not activate it.

## What this does not close

- The reflection reads the run record. It does not know *why* the model behaved as it did, and it never re-runs the tool to find out.
- The findings are a fixed rule set over a fixed record shape. They will not notice a failure mode nobody thought to write down.
- The lesson is a statement about what worked in one run, with one objective, on one host. It is not a general claim and it is not measured against anything.
- The policy proposal still goes through the registry, so the reflection loop inherits the registry's limits: the gate reasons only over the evidence fields the candidate supplies.
- There is no model in the loop. A model that could explain its own reasoning would also be able to rationalise a failure, and a rationale that is generated is not evidence.
