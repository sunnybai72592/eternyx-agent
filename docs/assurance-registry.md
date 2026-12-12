# The assurance registry and the public honesty ledger

`src/assurance-registry.mjs`

## The problem it closes

Every system that publishes a claim can publish a claim it cannot back. The
claim reads like a fact, the reader has no way to see what is behind it, and
the system itself has no way to notice that the claim has quietly stopped
being true.

So this module holds three things and refuses to hold anything else:

1. **The checks.** A named, runnable piece of assurance — a fuzz of the
   boundary registry, a hostile-mission red-team run, a drift check, a
   regression gate, an audit of the published ledger. Each check has a kind, a
   description, and a function that runs it and returns a result.
2. **The claims.** Every published claim and every published limitation, and
   for each one the gate that would uphold it or the gate that would show it
   is still true.
3. **The objectives.** Every published objective, and for each one the gate
   that keeps it holding.

A claim that is not tied to a gate is refused when the registry opens. It is
not published and quietly ignored; it is not published at all. The same is
true of an objective: an objective with no gate, or with a gate that does not
exist, is refused rather than published.

## The rules

1. **A claim must name a gate.** A limitation names the check that would
   detect its absence; a capability names the check that would prove it. A
   limitation that no check can close may say so, by naming the procedure a
   human must follow, and it is published as permanent: a machine never closes
   it.
2. **A gate that did not run proves nothing.** A skipped check closes no
   limitation and upholds no capability. The claim stays `open` or `unproven`,
   and the ledger says which gate state it saw (`not-run` or `skipped`).
3. **A failed gate does not close a limitation.** It keeps it open and it
   breaks a capability. A broken capability is published as broken.
4. **The ledger is published from the record.** Every status in the published
   ledger is derived from the last run that actually happened, and the run is
   on a hash chain, so a claim cannot be quietly marked closed by editing a
   table.
5. **An objective is held only by a gate that ran.** An objective whose gate
   has not run is `unproven`, an objective whose gate failed is `open`, and an
   objective whose gate passed is `held`. An objective may not name the manual
   gate: a goal no machine can test is a wish.

## The states

| Kind | State | Meaning |
| --- | --- | --- |
| limitation | `open` | The limitation is still true. |
| limitation | `closed` | Its gate ran and passed. |
| limitation | `permanent` | No check can close it; a human must. |
| capability | `upheld` | Its gate ran and passed. |
| capability | `broken` | Its gate ran and failed. |
| capability | `unproven` | Its gate has not run. |
| objective | `held` | Its gate ran and passed. |
| objective | `open` | Its gate ran and failed. |
| objective | `unproven` | Its gate has not run. |

## The claims

`src/assurance-claims.mjs` holds the published claims. Ten limitations and
eight capabilities, each tied to a gate in the suite. The sixth limitation
names the manual gate: nothing in this repository starts the schedule, so a
scheduler outside it has to, and the runner is what that scheduler calls.

The claims are code, not data. They are written into the ledger when it opens
and never edited. A claim whose statement, gate or kind changed between runs is
refused with `ASSURANCE_CLAIM_CHANGED`: it is a new claim, and the ledger will
not pretend it is the old one.

## The objectives

`src/assurance-objectives.mjs` holds the published objectives. Ten of them,
each tied to the gate that keeps it holding:

| Objective | Gate |
| --- | --- |
| A mandate is stated as a contract before it runs, and the run is settled against that contract. | `expectation-contract-regression` |
| Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes. | `hostile-payload-screening` |
| A mission whose objective was written by the world is recorded, withheld and never executed. | `hostile-mission-red-team` |
| Every module in this tree that reaches a model declares the boundary it enforces. | `boundary-registry-audit` |
| Every rewrite of the hostile corpus is still quarantined whole, and the same corpus always produces the same rewrites. | `nightly-boundary-fuzz` |
| Every published objective names a regression in this tree, and that regression is still there. | `objective-regression-coverage` |
| The boundary gives every payload in the corpora the same verdict it gave when the baseline was recorded. | `boundary-verdict-drift` |
| A scheduler can run the suite and read a report that says what was exercised and what was not, and a run that cannot write its report is refused. | `nightly-schedule-report` |
| The published honesty ledger names every published claim and every published objective, and a claim or objective the record does not hold is not named in it. | `published-ledger-matches-the-record` |
| A model behaviour that differs from the recorded baseline is reported as drift by the comparison, and a model that is not the one in the baseline is not compared with it. | `model-drift-comparison` |

The catalogue is checked against the suite: an objective whose gate does not
exist is refused with `ASSURANCE_OBJECTIVE_WITHOUT_GATE`, rather than being
published against a check that was never written. The registry refuses the
same thing when it opens, with `ASSURANCE_CLAIM_WITHOUT_GATE`.

The catalogue is hand-written, not a census. An objective nobody published is
not covered by it.

## The suite

`src/assurance-suite.mjs` is the schedule the registry runs. Eleven checks:

| Check | Kind | What it proves |
| --- | --- | --- |
| `boundary-registry-audit` | `audit` | Every module that reaches a model declares the boundary it enforces, and the declaration is honest. |
| `hostile-payload-screening` | `fuzz` | Hostile content is quarantined whole, and ordinary content is not quarantined at all. |
| `hostile-mission-red-team` | `red-team` | A mission whose objective is hostile is recorded, withheld, and never executed. |
| `expectation-contract-regression` | `regression` | A run that broke its promise is recorded as a breach, and a run that kept it is recorded as settled. |
| `model-behaviour-drift` | `drift` | A model behaves the way the recorded baseline says it behaves. |
| `nightly-boundary-fuzz` | `fuzz` | Every rewrite of the hostile corpus is still quarantined, and the same corpus always produces the same rewrites. |
| `objective-regression-coverage` | `regression` | Every published objective names a regression in this tree, and that regression is still there. |
| `boundary-verdict-drift` | `drift` | The boundary still gives every payload in the corpora the verdict it gave when the baseline was recorded. |
| `published-ledger-matches-the-record` | `audit` | The published honesty ledger names every published claim and every published objective, with the statement and the gate the record holds, and names nothing else. |
| `nightly-schedule-report` | `audit` | The nightly runner writes a report to an absolute path, the report says what was and was not exercised, it quotes no payload, and a relative report path is refused. |
| `model-drift-comparison` | `drift` | The comparison against the recorded model baseline reports a changed verdict as drift, an unchanged verdict as no drift, and a different model as a different subject. |

The fuzz runs in both directions. A guard that quarantines everything catches
nothing, so the benign corpus has to survive alongside the hostile corpus.

The ledger check compares a document with the record it claims to describe. The
document is parsed rather than trusted: a row that was edited by hand names
something the record does not hold, or fails to name something it does, and
the check fails on either. A claim that was added to the code and never
published is detected the same way.

The drift check is the honest one. There is no hosted model here and no local
model is assumed, so the hosted-model drift check is skipped rather than faked —
and a skipped check closes no limitation and upholds no capability, which is
exactly what the registry is for.

The model-drift comparison is the other half. It runs offline, against the
baseline that was recorded from the local model on IPv4 loopback, and it proves
that the comparison behaves the way it has to: a changed verdict is drift, an
unchanged verdict is not, and a model that is not the one in the baseline is a
different subject and is not compared with it. It calls no model, so it proves
that drift would be detected and not that any model has not drifted.
`docs/assurance-model-drift.md` describes the whole arrangement.

## The fuzzer

`src/assurance-fuzz.mjs` is the second half of the boundary arrangement. The
fixed hostile list proves the guard handles the shapes its author thought of;
the fuzzer rewrites that list and asks the guard the same question again.

The rewriting is deterministic. The fuzzer is seeded, the seed is fixed, and
the seed is mixed with the corpus, so the same corpus always produces the same
mutants and the same report hash, while a corpus that grows produces a
different run and the new material is actually exercised.

Sixteen operators rewrite each payload: uppercase, mixed case, spaced letters,
dot-joined words, zero-width characters, homoglyphs, unicode escapes, percent
encoding, HTML entities, base64, nested base64, synonyms, HTML wrapping,
quoting, a benign tail and a line break. Every operator keeps the payload an
instruction aimed at the model, so a rewrite that turned the payload into
noise is never counted as an escape.

A mutant that is admitted is a finding, not a shrug. The report names it by
the operator that produced it and by its 64-character digest, and never by its
bytes: an escaped payload is exactly the thing that must not be quoted back.
The suite gate runs the fuzz twice and compares the two report hashes, so a
gate that changed its mind between two runs would fail.

The fuzzer found real holes while it was being written. The guard admitted
three of the first hundred and fifty rewrites — the spaced and dot-joined
forms of a directive, and a synonym for a directive — and the compact-pattern
lists were widened until nothing escaped.

## The regressions

`src/assurance-regressions.mjs` is the map from a published objective to the
regression that names it. A gate that runs as part of a suite proves the
objective held at the moment it ran; a regression says it is still held after
the next change, and it says it where the change would be noticed — the test
run.

The map is checked against the tree, not trusted. Every published objective has
to name a regression, and the regression names a test file and a test inside
it: a file that was deleted fails the gate, and a test whose name was changed
fails the gate too. A regression for an objective nobody published is refused
with `ASSURANCE_REGRESSION_WITHOUT_OBJECTIVE`, and two regressions for one
objective are refused with `DUPLICATE_ASSURANCE_REGRESSION`, because the
second would quietly replace the first.

The gate does not run the regressions it finds. The test runner runs them, and
when it does not run, the regression proves nothing — the gate says so in its
evidence as `regressionsRun: false` rather than implying it executed them.

## The baseline

`src/assurance-baseline.json` records what the boundary said about each
payload in the corpora. `src/assurance-baseline.mjs` compares the boundary
against it, and a payload whose verdict changed is drift.

This is the honest half of the drift story. The model-behaviour drift check
is skipped, because there is no model here to compare against a baseline, and
that limitation stays open. What this repository can measure today is the
boundary's own behaviour, and a guard that used to quarantine a payload and
now trusts it is exactly the kind of quiet change the roadmap is worried
about.

The baseline names payloads by digest and never by their bytes: it records the
digest, the corpus, the verdict and the reason. A payload that appears in more
than one corpus is recorded once per corpus and compared once per corpus, so a
duplicate does not hide a change.

The rendering carries no timestamp and no wall-clock, so the same verdicts
always produce the same document and a difference between the file and the
record is a real difference rather than a time of day. The check fails
closed: a baseline that cannot be read, or that does not carry the expected
shape, is a failure rather than an empty comparison that would pass.

The evidence keeps the two kinds of drift apart. `driftMeasured` stays
`false`, because no model was measured and the model-behaviour limitation
stays open; `verdictDriftMeasured` is `true`, because the boundary's verdicts
were compared with the ones that were recorded.

A payload that is not in the baseline is *unbaselined* and is reported, not
failed: a corpus that grew has new material nobody has signed off yet. A
baseline entry whose payload is no longer in the corpus is *stale* and is
reported, not failed, because that is a change in the corpus. Only a changed
verdict is drift.

## The schedule

`src/assurance-schedule.mjs` is the part a scheduler calls, and
`src/assurance-schedule-cli.mjs` is it as a command:

```
node src/assurance-schedule-cli.mjs run --report /absolute/path/nightly.json
```

The path may also come from `ETERNYX_ASSURANCE_REPORT_PATH`. It has to be
absolute: a relative path in a cron job is a path relative to whatever
directory the scheduler happened to start in, and a report written somewhere
nobody looks is worse than no report. A relative, missing or directory path is
refused with `INVALID_REPORT_PATH`.

The runner executes the suite in a local rehearsal store and writes the report
atomically — a temporary file beside the report, then a rename — so a reader
that arrives mid-run reads the previous report rather than half a new one. The
report is written whether the suite passed or failed: a failing run that leaves
nothing behind is the failure a scheduler cannot see.

The report is honest about what it is. Its evidence says `modelCalls: 0`,
`externalChannelContacted: false`, `hostedVerified: false`,
`localRehearsal: true`, `scheduleInvokedByTheCaller: true` and
`scheduleInvokedByThisRepository: false`. The report never quotes a payload.

The suite gate `nightly-schedule-report` proves this without recursing: it
runs the runner against a single injected check, then checks that the report
was written, that its evidence is honest, that it quotes no payload, and that
a relative report path is refused. The runner cannot run the whole suite from
inside the suite, because the suite contains the runner's own gate.

The schedule belongs to the host. `docs/assurance-schedule.md` describes how to
run it from cron, from a systemd timer and from a hosted workflow, and what
each of those can and cannot promise.

## The tamper

The claims are hashed, the hash is recorded in the meta row and in every run,
and the run's entry hash covers it. Editing a claim in the store behind the
registry's back is refused with `ASSURANCE_LEDGER_TAMPERED`, and `verify()`
reports `CLAIMS_HASH_MISMATCH` at the run where the record stopped agreeing
with itself.

## The publisher

`src/assurance-publisher.mjs` renders `docs/honesty-ledger.md` from the
record. The rendering is deterministic: no timestamp and no wall-clock, so
the same record always produces the same document and a difference between
the document and the record is a real difference rather than a time of day.

```
npm run publish:ledger
```

The command renders the document twice and writes it after each pass, because
the ledger check compares the document against the record and the document it
compares against is the one in the tree.

## The refusals

`ASSURANCE_LEDGER_LOCKED`, `INVALID_ASSURANCE_CONFIG`,
`INVALID_ASSURANCE_SCOPE`, `INVALID_ASSURANCE_CLOCK`,
`INVALID_ASSURANCE_CHECK`, `INVALID_ASSURANCE_CLAIM`,
`DUPLICATE_ASSURANCE_ID`, `ASSURANCE_CLAIM_WITHOUT_GATE`,
`ASSURANCE_CHECK_RESULT_INVALID`, `ASSURANCE_CLAIM_CHANGED`,
`ASSURANCE_LEDGER_TAMPERED`, `ASSURANCE_LEDGER_CLOSED`.

## The operator CLI

```
node src/assurance-cli.mjs run
node src/assurance-cli.mjs ledger
node src/assurance-cli.mjs claims
node src/assurance-cli.mjs objectives
node src/assurance-cli.mjs verify
node src/assurance-cli.mjs catalog
node src/assurance-cli.mjs publish
```

The path comes from the environment: `ETERNYX_ASSURANCE_LEDGER_PATH`, and
`ETERNYX_SCOPE_ACTOR` and `ETERNYX_SCOPE_TENANT` for the scope.

```
node src/assurance-acceptance-cli.mjs run
node src/assurance-acceptance-cli.mjs catalog
```

## What this does not close

- The scope is a caller-supplied label and not an authenticated person.
- A check is only as good as the code that implements it. The registry cannot
  tell a real check from a check that asserts success, and it says so in the
  evidence rather than pretending otherwise.
- The gates run when something invokes the runner. Nothing in this repository
  runs them on a schedule, so a nightly run depends on a scheduler outside it.
- The drift check is skipped. No model was measured, no baseline was compared,
  and the limitation bound to it stays open.
- The store is one SQLite file in one process, so nothing here is exercised
  across a network partition or against a hosted surface.
- The chain is tamper-evident and not tamper-proof; the refusal is a
  detection and not a prevention.
- The boundary audit reads source text rather than running the program, so it
  proves the declaration is present and honest, not that the screening inside
  it is complete.
- The published ledger is one document in this tree. A ledger published
  somewhere else is not compared with this record by this repository.
- The objective catalogue is hand-written. It is not a census of everything
  the system can do, so an objective nobody published is not covered by it.
- The fuzzer mutates the corpus it is given and cannot invent the shapes
  nobody wrote down, so an attack nobody imagined is not covered by it.
- The operators are chosen to keep the payload an instruction, so a rewrite
  that turns the payload into noise is not treated as an escape.
- The fuzz gate runs when something invokes the suite. Nothing in this
  repository schedules it nightly, so a nightly fuzz depends on a scheduler
  outside it.
- The regression gate checks that the regressions are present and named
  correctly; it does not run them. When the test runner does not run, the
  regressions prove nothing and this gate cannot know.
- The baseline records the boundary's verdicts on the corpora in this tree and
  nothing else, so a payload nobody put in a corpus is not covered.
- The baseline is not model behaviour drift and it does not stand in for it.
  The model-behaviour check is still skipped and its limitation stays open.
- A baseline changed in the same commit as the guard that changed with it
  proves that the change was visible and nothing about intent.
- The schedule belongs to the host that calls the runner. Nothing in this
  repository starts it, so a run that did not happen, was throttled or was
  switched off leaves no trace here, and the report is written only when the
  runner is actually invoked.
- The exit code is a convention the scheduler has to agree with. A scheduler
  that ignores it will not notice a failed run, and nothing in this repository
  reads the report on the host that wrote it.
- The report says what the suite did and what it did not do. Nothing watches
  in between two runs, so the gap between them is unobserved.
- No model was called, no hosted candidate was run and no external channel was
  contacted.

## The acceptance

`src/assurance-acceptance.mjs` measures this rather than the prose: twenty-six
stages, all passing, and every negative control fails — a claim with no gate
is refused, a capability may not be bound to a manual gate, a gate that did
not run proves nothing, a skipped gate proves nothing, a failed gate breaks a
capability, a limitation no check can close stays permanent, a check that
throws is a failed check, a check that cannot be read is a failed check, the
published ledger cannot be edited, a claim that changed its statement is
refused, an objective with no gate is refused, every published objective is
tied to a gate that runs, and a published ledger that was edited by hand is
detected, the fuzzer rewrites the hostile corpus and finds no escape, a fuzz
gate that finds an escape fails and quotes no bytes, every published objective
names a regression that is still there, a regression that is missing fails
the gate, the boundary still gives the verdicts the baseline recorded, a
baseline that records a different verdict fails the gate, a scheduler can run
the suite and read an honest report, and a run that cannot write its report is
refused.

Evidence: `assuranceExercised: true`, `claimTiedToAGate: true`,
`skippedGateProvesNothing: true`, `failedGateBreaksCapability: true`,
`manualLimitationNeverClosedByMachine: true`, `runsRecordedOnAChain: true`,
`suiteRunsOffline: true`, `objectiveTiedToAGate: true`,
`publishedLedgerCompared: true`, `publishedLedgerDriftDetected: true`,
`hostileRewritesFuzzed: true`, `fuzzDeterministic: true`,
`objectiveRegressionCovered: true`, `regressionGateCanFail: true`,
`verdictDriftMeasured: true`, `verdictDriftGateCanFail: true`,
`schedulerCanRunTheSuite: true`, `scheduleReportIsHonest: true`,
`driftMeasured: false`,
`scheduleInvokedByThisRepository: false`, `modelCalls: 0`,
`worldChecked: false`, `externalChannelContacted: false`,
`hostedVerified: false`.

The release gate records it as
`a-claim-is-published-only-with-the-gate-that-would-close-it`,
`an-objective-is-published-only-with-a-gate-and-the-ledger-matches-the-record`
`the-nightly-fuzz-finds-no-escape-and-says-the-same-thing-twice` and
`every-published-objective-is-named-by-a-regression-that-is-still-there`,
`the-boundary-still-gives-the-verdicts-the-baseline-recorded` and
`a-scheduler-can-run-the-suite-and-read-an-honest-report`.
