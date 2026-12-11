# The safe unattended resume

A mandate that suspended is a mandate that stopped. The previous slice built the stop: the supervisor suspends, the host releases its slot, and an escalation carries the reason to a human.

It left one question open. The escalation was a record of a human decision and not a trigger for one. A human could resolve the escalation, and the mandate would still stay suspended — so the system had a way to say "a person looked at this" and no way to say "and now it may continue".

That is what this slice closes. `src/mandate-host.mjs` gained `resume`, and `src/autonomy-supervisor.mjs` gained a resume that is itself bounded and typed.

## Three things must be true before a mandate goes back to work

The host is the only component that can see all three, so the host is where they are checked.

### 1. A human decided

The escalation for this mandate must be in the `resolved` state. Resolving one requires the operator key — a secret the surface is configured with and the automation is not. The supervisor and the ledger bridge hold no key, so they can raise an escalation and cannot close one. The code cannot call it, not merely the code does not call it.

A resume without a resolved escalation is refused with `HOST_ESCALATION_NOT_RESOLVED`. A resume whose escalation belongs to a different mandate is refused with `HOST_ESCALATION_MISMATCH`. A resume whose escalation chain does not verify is refused with `HOST_ESCALATION_CHAIN_INVALID`.

### 2. Nothing uncertain is left behind

If the ledger still holds a reserved action for this mandate, the outcome of that action is unknown. Resuming would run it again, and an unknown outcome is exactly the thing that must not be run twice.

The resume is refused with `HOST_UNCERTAIN_ACTION_UNRESOLVED` until the action has been resolved on the ledger — settled or abandoned, by a human, with the decision on the chain.

### 3. The mandate still has room

The supervisor checks the cycles, the executions and the expiry, and refuses with the budget it ran out of. A resume grants **no new budget**: `maxCycles`, `maxExecutions` and `expiresAt` are unchanged by a resume. A mandate that was given ten cycles has ten cycles, no matter how many times it is resumed.

## The typed confirmation

Resuming is not a matter of passing an id. The supervisor requires the exact confirmation string `RESUME <reviewHash>`, where `reviewHash` is the hash of the manifest a human approved. A wrong or partial confirmation is refused with `SUPERVISOR_APPROVAL_REQUIRED`. The hash is checked against the stored manifest, so the confirmation names the specific mandate body that was approved.

## The resume count is bounded

The number of resumes is derived from the event chain — the count of `resumed` events for that mandate — not from a counter that can be edited. It is capped at `MANDATE_BOUNDS.maxResumes` (3). A fourth attempt is refused with `MANDATE_RESUME_BUDGET_EXHAUSTED`.

This is deliberately small. A mandate that suspends three times has something wrong with it that a human should look at, and the system should be getting more suspicious of resuming it, not less.

## The new fence

A resume re-claims a slot, and a slot is taken with a new fence. The host that was fenced out cannot come back under the old fence, and the host that resumes holds a current one. The fence is not a formality: an action reserved under the old fence is refused with `FENCE_STALE`.

## Using it

```
npm run accept:resume
node src/resume-acceptance-cli.mjs run
node src/resume-acceptance-cli.mjs catalog
```

The catalog prints the bounds a resume operates under and the chain of a throwaway supervisor instance.

## Evidence

- `src/resume-acceptance.mjs` — 11 stages, all passing. It measures the resumes, not the parts: a suspended mandate raised an escalation; a resume without a human decision is refused; a resume cannot be unlocked by the machine; a human decision resumes the mandate under a new fence; a resume with an uncertain action is refused; a resume succeeds once the uncertain action is resolved; a resume grants no new budget; the number of resumes is bounded; a resume needs the typed confirmation; the resume is on the supervisor chain; the report names what was and was not exercised.
- `test/resume.test.mjs` — 12 tests, all passing.
- Release gate leg `a-suspended-mandate-resumes-only-on-a-human-decision-and-with-nothing-uncertain-left-behind`.

## What this does not close

- **Three SQLite files in one process.** The rehearsal is one machine and one process, so a network partition is still not exercised (`networkPartitionExercised: false`).
- **The host id is a label, not an authenticated principal.** A host that can name itself can register itself.
- **No external channel is contacted.** The escalation transport is a local outbox, and the evidence says so (`externalChannelContacted: false`).
- **The resume is still an explicit call.** Nothing watches for a resolved escalation and starts the mandate by itself. A human — or a supervisor process that holds the operator key — must call `resume`. This makes unattended operation *possible*; it does not yet make it *automatic*.
- **The operator key is a single shared secret in this rehearsal.** It is not per-operator, not rotatable, not revocable, and it is compared in memory as a digest with a length-independent comparison. A production surface would need per-operator identity and an auditable revocation.
- **No model was called** (`modelCalls: 0`), and **no hosted candidate was run** (`hostedVerified: false`).
