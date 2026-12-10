# The long-horizon objective runtime

Everything in this repository that acts, acts once. The agent loop runs a conversation and returns a record. The durable scheduler hands out a work item and takes it back. The autonomy supervisor runs a cycle. Each is bounded by a step count, a call count or a duration, and each ends.

A real objective does not end. "Find out why the nightly reconciliation disagrees with the ledger, fix it, and prove the fix" is a sequence of sub-objectives that depends on what the previous one found. Nothing in the repository could hold that: there was no place to put the intermediate state, no way to resume after a crash, and no way to know that the work it was about to repeat was work it had already done.

`src/objective-runtime.mjs` is that runtime. `src/long-horizon-runner.mjs` is what drives it.

## Three ideas

**Progress is a durable checkpoint, not an in-memory value.** After every step the run writes its state, its receipts and its plan to a local store. A process that dies mid-objective is resumed from the last checkpoint. The resume is a reviewed, recorded act, not an automatic restart.

**A step may not repeat itself.** Every step carries the digest of the state it was planned against. If the state has moved on, the step is stale and is refused (`STEP_IS_STALE`). This is what stops a resumed run from quietly redoing work that a later step already invalidated.

**The wall-clock budget is checked before each step, not after it.** `canStep` is consulted before a step starts, so a run that has run out of time stops before it starts the next one, and the reason is recorded.

## Who decides what

The split is deliberate and each part owns exactly one thing:

- the **runtime** owns durability and bounds;
- the **planner** owns what to try next;
- the **agent loop** owns the propose-validate-authorize-execute-verify cycle for one turn;
- the **verifier** owns the verdict.

Nothing in the runner can declare success on its own. A run is completed only when the verifier says the objective was met against the reviewed criteria, and the criteria are fixed when the run opens — a run that could rewrite its own success criteria would be a run that cannot fail.

The planner is a function, not a model. That keeps the runner testable offline and keeps the decision about *what to do* out of the component that decides *how long to keep going*.

## A failed step is not progress

A step that fails is recorded as a failed step and the run continues, because a long objective is expected to contain failed attempts. What is not allowed is for a failure to be reported as progress, so the recorded result keeps the status, the receipts and the refusals of the step as they were.

## The bounds

| Bound | Meaning |
| --- | --- |
| `maxSteps` | steps the run may take |
| `maxStepMs` | the worst-case duration of one step, used to check the wall clock |
| `maxTotalMs` | the total wall-clock budget of the run |
| `maxToolCalls` | tool calls the run may make in total |

A bound that is missing or out of range is a denial, not a default.

## Operator surface

```
node src/objective-runtime-cli.mjs runs
node src/objective-runtime-cli.mjs state <runId>
node src/objective-runtime-cli.mjs events [limit]
node src/objective-runtime-cli.mjs verify
```

The path comes from `ETERNYX_OBJECTIVE_RUNTIME_PATH`. The CLI only reads. Opening, committing, resuming, completing and abandoning a run are reviewed actions.

## Release gate

`long-horizon-objective-completes-across-restarts` in `src/release-acceptance.mjs` proves:

- a step is committed against the state it was planned against;
- a stale step is rejected rather than recorded;
- a run resumes only from a checkpoint it can name by digest;
- a run survives the process that opened it;
- the step budget is checked before a step rather than after it;
- only a verifier verdict may complete a run;
- the runner completes a run when the verifier is satisfied and abandons it when the planner stops.

The gate runs entirely offline.
