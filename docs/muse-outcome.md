# The Muse outcome check

One check decides whether a goal was achieved. It is not the model, and it is
not the lifecycle status.

## Why it exists

The Muse loop used to call a run `done` in exactly one place: the plan
reached a `respond` step. That is a statement about the plan, not about the
goal. The planner is a model, so it could:

- answer `99` for a sum the receipts prove is `37`;
- run `math.sum` over `10` and `20` when the goal named `12` and `25`;
- drop the step the goal needed and still end the run `done`;
- claim a draft was saved when nothing saved it;
- claim a record was deleted when the only thing that happened was an approval.

Every one of those ended `done`, with the model's own words as the outcome and
the receipts sitting next to them, never joined.

## What the check does

`src/muse/outcome.mjs` is the whole check. It has three inputs and one
output.

**1. The contract — derived from the user's words, at intake.**
`deriveContract(objective)` reads the goal and says what it requires, in
reviewed terms: the sum of the numbers it named, the words in the text it
quoted, the side effect it asked for. The contract is written to the thread's
`expectation` turn before the plan exists, so the bar the run is judged
against is on record before the model has had a say. The contract never comes
from the model's rewritten objective and never from the plan.

**2. The evidence — re-verified, not trusted.**
Each receipt is taken from the hash-chained thread and re-checked here: a
local receipt with the tool's own verifier, a connector receipt structurally.
A receipt that is not bound to the plan that is running is not evidence for
it, and a receipt that is bound to a different plan digest is rejected.

**3. The reply — the agent's claim, never the outcome.**
The reply is kept as the claim. It is checked against the evidence: a reply
that states a number the evidence does not support, or asserts an effect no
receipt proves, is recorded as a contradiction and flagged in the summary.

The check recomputes the expected value from the goal's own inputs and
compares. That is what makes a coincidental total fail: `15 + 22` is `37`, but
the goal asked for `12` and `25`, so the work used different inputs and the
goal is not proved.

## The verdict

| verdict | meaning |
| --- | --- |
| `answered` | the goal was a question; it was answered, and nothing was claimed to have happened |
| `verified` | every requirement is met and proved by re-verified evidence |
| `partial` | part of the goal is proved and the rest is named as missing |
| `waiting` | a decision or a pending piece of evidence is what is missing |
| `blocked` | a prerequisite does not exist yet (no such capability) |
| `failed` | the work ran and did not produce the goal |

Missing evidence is never upgraded to success. The verdict is derived, never
asserted.

The verdict and the lifecycle status are two different things and are
reported separately. `state: 'done'` says where the loop stopped; `verdict`
says what was really achieved. A client must read the verdict — and the
preview's UI does.

## What the result carries

```json
{
  "verdict": "partial",
  "summary": "Achieved: the sum of 12 and 25 is 37. Outstanding: the draft is saved — no capability named draft.save is registered.",
  "satisfied": [{ "id": "sum", "statement": "the sum of 12 and 25 is 37", "tool": "math.sum" }],
  "outstanding": [{ "id": "draft-save", "reason": "MISSING_CAPABILITY", "capability": "draft.save" }],
  "evidence": [{ "stepId": "s1", "tool": "math.sum", "output": { "sum": 37 }, "outputHash": "…" }],
  "contradictions": [],
  "nextAction": "Ask the agent to finish the outstanding part with the inputs the goal named.",
  "claim": "The total is 37."
}
```

The summary is composed from the evidence and the gaps. The reply is in
`claim`, and it never stands in for the outcome.

## Where it is applied

- The initial run, the approval resume and the refusal, in
  `src/muse/orchestrator.mjs`.
- The preview's agent routes (`/api/muse/goal`, `/api/muse/approve`,
  `/api/muse/deny`) and the thread routes, in `src/preview-muse.mjs` and
  `src/preview-runtime.mjs`.
- The preview's UI, which renders the verdict, what was achieved, what
  remains and the next available action.
- Memory: an episode records the proved summary, never the agent's words, and
  only counts as `done` when the goal was fully achieved.
- The release gate, in the leg `a-muse-run-never-reports-a-completion-it-cannot-prove`.

## What this does not close

- The contract is a deterministic reading of the goal's own words. A goal
  phrased in a way these rules do not recognise produces no requirement and
  is answered as a question. The check can say "nothing is required here"; it
  cannot invent a requirement it does not know, and it cannot tell whether
  the goal was a good idea.
- The check proves what the goal *names*. It cannot judge the quality of an
  answer to an open question, and a goal whose real requirement is implicit
  is only as good as the words it was given.
- An effect is proved only when its receipt confirms a destination **and** a
  revision, and — when the capability declares which argument carries the
  content it stores — the digest of the content read back from the
  destination. A system that returns no read-back cannot be verified here,
  and the effect stays unproved. The gate in front of the effect is a
  separate subsystem; see [the scope of a goal](muse-scope.md).
- The local tools work in whole numbers. A goal that needs a decimal is
  reported as an unsupported format (`blocked`, `UNSUPPORTED_NUMBER_FORMAT`)
  rather than answered with a number nobody computed.
- The check is offline and local. It uses no model, no provider and no
  network, and it says nothing about whether the goal was worth doing.
- The preview's agent still runs the five deterministic local tools. No
  connector is registered in the preview, so any effect the goal asks for is
  `blocked` there and says so.
