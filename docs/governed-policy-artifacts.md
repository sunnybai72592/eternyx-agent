# Governed self-improvement: versioned policy artifacts

Four separate promotion paths in the runtime used to end in a hard denial: `HYPOTHESIS_PROMOTION_LOCKED`, `GENERATION_PROMOTION_LOCKED`, `LEARNING_PROMOTION_LOCKED` and `EVOLUTION_PROMOTION_LOCKED`. Each subsystem would collect prospective evidence, report `candidate_for_manual_review`, and then refuse the promotion outright. Collecting evidence you are structurally forbidden to act on is not learning; it is a growing pile of unreviewed guesses.

`src/policy-artifacts.mjs` is the governed alternative. A policy change is not a mutation of running behaviour and it is not an automatic consequence of a good score. It is a *versioned artifact* with a hash-chained record, an immutable version history, a rollback path, and a kind-specific acceptance gate that the evidence must pass before a candidate may be activated at all.

```
propose -> review -> activate
```

## The lifecycle

**Propose.** The operator submits a candidate: a kind, a payload, and the evidence that motivated it. The candidate is stored with a version number, a manifest and a `reviewHash` over that manifest. The gate is evaluated immediately, so a candidate that cannot pass is refused before it is ever reviewed. A candidate expires five minutes later if it is not activated.

**Activate.** The only operation that changes what a consumer sees. It needs the exact typed confirmation `APPROVE <reviewHash>` over the candidate's own manifest. The previous active version is superseded, not deleted.

**Roll back.** A rollback is itself a reviewed, recorded activation of an earlier version. It needs `ROLLBACK <reviewHash>` over that earlier version's manifest. The chain shows that the system moved backwards and why.

## The gates

A gate is the part that keeps this from being the thing it replaces. A candidate can be refused by the system itself, before any operator review.

### `hypothesis-gate`

A hypothesis rule may only be activated when it actually beat the baseline on paired observations, and only when there are enough of them for the comparison to mean anything:

| Condition | Refusal |
| --- | --- |
| `paired < 3` | `INSUFFICIENT_PAIRED_EVIDENCE` |
| `candidateWins <= candidateLosses` | `CANDIDATE_DID_NOT_IMPROVE` |
| `candidateError >= baselineError` | `CANDIDATE_ERROR_NOT_LOWER` |

The metrics are the same ones `src/learning-history.mjs` already reports, so a learning summary can be the evidence without translation.

### `retry-safety-gate`

A retry policy may be *more* conservative than the current one. It may never widen the set of retryable failures. A candidate that classifies a code as retryable which the shared policy treats as terminal is refused with `RETRYABLE_SET_WIDENED`.

This is the gate that matters most. Widening the retryable set is how a self-improving system ends up re-running a governance denial, and `src/retry-policy.mjs` is the single shared definition of "retryable" across every durable worker surface. A policy artifact that contradicted it would create exactly the drift the shared module exists to prevent.

## The registry

`openPolicyArtifacts(path, {mode:'offline-review', scope})` opens one SQLite database bound to an exact actor and tenant. The mode is locked to `offline-review`; a foreign database, a foreign scope or a non-absolute path is refused. The event log is append-only and hash chained: a trigger refuses any update or delete, and `verify()` recomputes the whole chain, failing closed at the first broken sequence number, broken payload digest or broken head.

The kinds of policy are fixed in code (`hypothesis.rule`, `retry.policy`). A new kind is a code change, not an operator choice, so a caller cannot invent a policy namespace.

## Consuming a policy

`effectiveRetryPolicy(store)` returns the active `retry.policy` artifact if there is one, and the built-in default otherwise. The artifact's retryable set is intersected with the shared `RETRYABLE_ERRORS`, so the effective policy is always at least as conservative as the default even if the artifact was written before the shared set changed.

```js
const artifacts = openPolicyArtifacts(path, { mode: 'offline-review', scope });
const policy = effectiveRetryPolicy(artifacts);
```

## Operator surface

`src/policy-artifacts-cli.mjs` exposes only what an operator may read: `list` for every version and its state, `active <kind>` for the active artifact, `events [limit]` for the hash-chained log, `verify` to recompute the chain, and `retry-policy` for the effective policy. It never proposes, never activates and never guesses a review hash. The path comes from `ETERNYX_POLICY_ARTIFACTS_PATH`.

## Release gate

The local release gate records a `governed-policy-promotion` check. It proves that a candidate which lost on the evidence cannot be activated even with a correct review hash, that activation without the exact typed confirmation is refused, that a retry policy which widens the retryable set is refused by the gate, that an earlier version can be rolled back to, and that the chain verifies afterwards.

## What this does not close

The registry is a store of proposals, not a learning loop: something else still has to gather the evidence and submit the candidate, and the gates only judge the metrics they are given, so a dishonest evidence set would pass a dishonest gate. Promotion is still a human decision, and there is no automatic promotion path in this file at all. The kinds of policy are fixed in code, so the registry cannot yet hold a policy about anything the operator does not have a code change for. The underlying promotion denials in the hypothesis, generation, learning and evolution subsystems are still in place: this registry is where a promotion would be *recorded*, and wiring those subsystems to it is separate work.
