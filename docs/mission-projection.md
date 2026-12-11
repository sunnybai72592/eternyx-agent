# The mission projection

A person opens a mission and wants four things: how far along is it, what has
it cost, how did it end, and what is the evidence for that answer.

The cheap way to give them that is a summary written by a model. The expensive
way — the way that is actually trustworthy — is to read the records that
already exist and show what they say, with a source attached to every number.

`src/mission-projection.mjs` does the second thing. It reads the objective
runtime for progress, the cost ledger for money, the expectation contract for
the promise and whether it was kept, and the audit chain for the evidence. It
writes no prose and calls no model, so there is nothing in the output that
could be a story rather than a reading of the records.

## Every fact names its source

The projection returns a `facts` list. Each fact is an id, a label, a value, the
source it was read from, and a digest over that source and value:

```
{ id: 'cost-spent', label: 'Spent, in micro units', value: 1000000, source: 'ledger', evidence: '…64 hex…' }
```

A number with no source is not shown at all. The source is one of `runtime`,
`ledger`, `contract` or `chain`, and the evidence digest lets an operator
re-derive the fact from the same record rather than taking it on trust.

## A missing record is an absence, not a zero

This is the rule that separates a projection from a report.

If a mission was never opened in the cost ledger, the projection says
`cost.known: false` and `spentMicro: null`, and it names the absence in plain
language:

> No cost was recorded for this mission, so no cost can be shown.

It does not report zero. Zero is a claim — it says the mission spent nothing.
A mission with no cost record has an *unknown* cost, and the projection says
so. The acceptance asserts this directly: no ledger fact appears at all when
there is no ledger record.

## The outcome is definitive only when the records make it so

Six outcomes are possible, and only four of them are definitive:

| Outcome | Definitive | When |
| --- | --- | --- |
| `running` | no | the run is still open |
| `unsettled` | no | the run finished but its contract was never settled |
| `completed` | yes | the verifier said the objective was met and the contract was kept |
| `not-verified` | yes | the verifier said the objective was **not** met |
| `breached` | yes | the run broke a clause of its contract |
| `abandoned` | yes | the run was abandoned and kept its history |

Two orderings matter:

- **A breach outranks a completion.** A run that broke its contract did not
  succeed, however tidy the rest of the record looks.
- **A run whose verifier said no is not a success.** `not-verified` is
  reported as `not-verified`, not softened into "did not complete".

And a finished run whose contract was never settled is **not** given a
definitive outcome, because nobody checked it against its promise.

## The chain must verify first

A broken chain is refused, not partially projected. If the audit chain does
not verify, every other number would be a reading of a history that may have
been rewritten, so `project()` returns `PROJECTION_CHAIN_INVALID` before it
says anything at all.

The acceptance proves this against a real tamper: a writer with filesystem
access drops the append-only trigger and rewrites a recorded payload, and the
projection refuses rather than reading the tampered record.

## The projection is reproducible

The same records project to the same `projectionHash`, so two operators
comparing screens are comparing the same facts rather than two renderings of
them. The hash covers the mission id, progress, cost, outcome, evidence, facts
and unknowns.

## Refusals are the point

| Situation | Refusal |
| --- | --- |
| the surface is opened outside a rehearsal | `MISSION_PROJECTION_LOCKED` |
| a source cannot be read | `INVALID_PROJECTION_SOURCE` |
| the scope is not an actor and a tenant | `INVALID_PROJECTION_SCOPE` |
| the request is not a mission id | `INVALID_PROJECTION_REQUEST` |
| the chain does not verify | `PROJECTION_CHAIN_INVALID` |
| the mission has no run | `PROJECTION_MISSION_UNKNOWN` |
| two contracts exist for one mission | `PROJECTION_AMBIGUOUS` |

A projection that cannot say "I do not know" is a narration wearing the
costume of a report.

## Using it

```
npm run accept:projection
node src/projection-acceptance-cli.mjs run
node src/projection-acceptance-cli.mjs catalog
```

The catalog prints the outcomes, the refusals and the evidence flags. It never
touches a live mission.

## Evidence

- `src/projection-acceptance.mjs` — 16 stages, all passing. It measures that a projection shows progress, cost, outcome and evidence; that every fact names its source; that a mission with no cost record is reported as absent rather than zero; that the cost shows the ceiling beside the spend; that a completed run projects a definitive outcome; that a run the verifier refused is not a success; that a breach outranks a completion; that an open run has no outcome; that a finished run with no settlement is not definitive; that an abandoned run is reported as abandoned; that a tampered chain is refused; that a mission that was never run is refused; that two contracts for one mission are refused as ambiguous; that the same records project to the same hash; that the projection names what it cannot say; and that the report names what was and was not exercised.
- `test/projection.test.mjs` — 18 tests, all passing.
- Release gate leg `a-mission-is-projected-from-its-records-and-not-summarised`.

## What this does not close

- **The projection reads the record, not the world.** It can be right about the log and wrong about the cause. `worldChecked: false` is in the evidence.
- **No model was called** (`modelCalls: 0`), **no summary was written by one** (`summaryModelWritten: false`), **no hosted candidate was run** (`hostedVerified: false`), and **no external channel was contacted** (`externalChannelContacted: false`).
- **There is no user identity behind a projection.** The operator scope is a scope and not a person. `userIdentityBehindProjection: false` is in the evidence.
- **The projection is only as good as the records it reads.** If a subsystem did not record something, the projection cannot show it, and it does not invent a substitute. It can show the absence of a record; it cannot show the absence of a fact.
- **The chain is tamper-evident and not tamper-proof.** A writer with filesystem access can tamper, and the refusal is the only defence — the module cannot prove the record was never rewritten.
- **This is a local rehearsal.** SQLite files in one process, no network partition, no external channel, no hosted surface. It does not demonstrate that the projection holds against a distributed or adversarial record.
