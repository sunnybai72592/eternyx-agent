# Whole-objective verification

A tool receipt proves that one deterministic action produced one verified output. It says nothing about whether the objective as a whole was fulfilled. Until now the agent loop reported `objectiveVerified: false` unconditionally, because nothing in the runtime could honestly say otherwise: the loop had the receipts and the final answer, but no reviewed statement of what "fulfilled" means.

`src/objective-verifier.mjs` closes that gap without inventing a claim it cannot support.

## Criteria are reviewed input

The operator states the acceptance criteria before the run. They are not model output. The agent cannot invent the bar it is then judged against, and a criterion set that the model produced would be exactly the thing an independent check is supposed to replace.

A criterion is `{id, statement}`. The statement is free text for a general adjudicator. The bundled deterministic adjudicator (`createToolEvidenceAdjudicator`) understands one narrow, fully explicit form:

```
tool:math.sum.sum == 10
```

It means: some verified receipt from `math.sum` has `output.sum === 10`. Anything else it cannot settle, and it says so.

## Three verdicts, and no fourth

| Verdict | Meaning |
| --- | --- |
| `verified` | Every criterion was adjudicated `met` by the recorded evidence. |
| `not_verified` | At least one criterion was adjudicated `not_met`. A receipt contradicts it. |
| `insufficient_evidence` | The evidence could not settle the criteria: no verified receipts, an inconclusive adjudicator, or a budget too small to adjudicate everything. |

`insufficient_evidence` is a distinct outcome precisely so that it cannot be confused with either a pass or a fail. A criterion the adjudicator cannot settle is never rounded up to a pass, and an inconclusive criterion never drags a real contradiction into a pass either: if any criterion is inconclusive the verdict is `insufficient_evidence`, not `verified`.

The only way to reach `verified` is to have every criterion met, every criterion adjudicated, and at least one verified receipt in hand.

## The budget is hard

Every criterion costs one adjudication. The verifier is created with a maximum number of adjudications. When the criterion list is larger than that budget the request is refused *before the first adjudication is spent*, and the verdict is `insufficient_evidence` with reason `ADJUDICATION_BUDGET_EXHAUSTED` and `adjudications: 0`.

This is deliberately not a partial adjudication. A verifier that can only afford half the criteria must not be allowed to report on the half it could afford, because that would make the budget a lever on the verdict rather than a limit on it.

There is no retry and no escalation. The verifier cannot ask for more budget, cannot try a second adjudicator and cannot treat an error as a pass. An adjudicator that throws is recorded as `unknown` and becomes `insufficient_evidence`.

## Only verified receipts count

A receipt is evidence only when the runtime says it was verified. Unverified receipts, receipts without a tool or a task identifier and receipts without an output are dropped before adjudication starts, so a failed call can never be counted towards an objective. When every receipt is dropped, the verdict is `insufficient_evidence` with reason `NO_VERIFIED_RECEIPTS`.

## The agent loop

`src/agent-loop.mjs` accepts an optional `verifier` and a matching `criteria` list. Without them the loop behaves exactly as before and never claims the objective was fulfilled. With them, the verifier is consulted once, after the conversation completes, and:

- `result.objectiveVerified` becomes the verdict rather than a hardcoded `false`;
- `result.verification` carries the full report: state, reason, per-criterion verdicts and rationales, adjudication count and a `verificationHash` over the report;
- the verdict is folded into `runDigest`, so two runs with the same receipts but different verdicts have different digests.

A criteria list without a verifier is refused. So is a verifier without criteria.

`src/agent-intelligence-rehearsal.mjs` now uses the verifier with reviewed fixture criteria. Its `objectiveVerified` was previously a hardcoded `false`; it is now a real verdict derived from the recorded receipts.

## Operator surface

`src/objective-verifier-cli.mjs` verifies a recorded run against a reviewed criteria file:

```
node src/objective-verifier-cli.mjs verify --run <run.json> --criteria <criteria.json>
```

Both paths must be absolute local files. The run file is a JSON object with `objective`, `receipts` and `final`; the criteria file is a JSON array of `{id, statement}`. The CLI prints the verdict as JSON. It never runs a tool, never contacts a model and never approves anything: it reports what the recorded evidence supports. An unknown command exits with `INVALID_VERIFIER_COMMAND`.

## Release gate

The local release gate records an `objective-verification-against-receipts` check. It proves a real pass, a contradiction, an inconclusive criterion, a budget refusal with zero adjudications spent, and the no-receipts refusal.

## What this does not close

The verdict is only as good as the criteria and the adjudicator. The bundled adjudicator is a deterministic local checker for one explicit statement form; a genuinely open-ended objective needs an adjudicator that can reason about the receipts, and that is a model call this system does not make offline. The criteria are still asserted by the operator and are not themselves verified against anything. The verifier sees the recorded receipts, not the intermediate tool inputs, so it can confirm that an output was produced but not re-derive it from the inputs. And the verdict is a statement about evidence, not about the world: it says the recorded evidence satisfies the reviewed criteria, and nothing beyond that.
