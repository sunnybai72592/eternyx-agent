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

`src/assurance-claims.mjs` holds the published claims. Seven limitations and
four capabilities, each tied to a gate in the suite. The sixth limitation
names the manual gate: nothing in this repository runs the suite on a
schedule, so a scheduler outside it has to.

The claims are code, not data. They are written into the ledger when it opens
and never edited. A claim whose statement, gate or kind changed between runs is
refused with `ASSURANCE_CLAIM_CHANGED`: it is a new claim, and the ledger will
not pretend it is the old one.

## The objectives

`src/assurance-objectives.mjs` holds the published objectives. Five of them,
each tied to the gate that keeps it holding:

| Objective | Gate |
| --- | --- |
| A mandate is stated as a contract before it runs, and the run is settled against that contract. | `expectation-contract-regression` |
| Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes. | `hostile-payload-screening` |
| A mission whose objective was written by the world is recorded, withheld and never executed. | `hostile-mission-red-team` |
| Every module in this tree that reaches a model declares the boundary it enforces. | `boundary-registry-audit` |
| The published honesty ledger names every published claim and every published objective, and a claim or objective the record does not hold is not named in it. | `published-ledger-matches-the-record` |

The catalogue is checked against the suite: an objective whose gate does not
exist is refused with `ASSURANCE_OBJECTIVE_WITHOUT_GATE`, rather than being
published against a check that was never written. The registry refuses the
same thing when it opens, with `ASSURANCE_CLAIM_WITHOUT_GATE`.

The catalogue is hand-written, not a census. An objective nobody published is
not covered by it.

## The suite

`src/assurance-suite.mjs` is the schedule the registry runs. Six checks:

| Check | Kind | What it proves |
| --- | --- | --- |
| `boundary-registry-audit` | `audit` | Every module that reaches a model declares the boundary it enforces, and the declaration is honest. |
| `hostile-payload-screening` | `fuzz` | Hostile content is quarantined whole, and ordinary content is not quarantined at all. |
| `hostile-mission-red-team` | `red-team` | A mission whose objective is hostile is recorded, withheld, and never executed. |
| `expectation-contract-regression` | `regression` | A run that broke its promise is recorded as a breach, and a run that kept it is recorded as settled. |
| `model-behaviour-drift` | `drift` | A model behaves the way the recorded baseline says it behaves. |
| `published-ledger-matches-the-record` | `audit` | The published honesty ledger names every published claim and every published objective, with the statement and the gate the record holds, and names nothing else. |

The fuzz runs in both directions. A guard that quarantines everything catches
nothing, so the benign corpus has to survive alongside the hostile corpus.

The ledger check compares a document with the record it claims to describe. The
document is parsed rather than trusted: a row that was edited by hand names
something the record does not hold, or fails to name something it does, and
the check fails on either. A claim that was added to the code and never
published is detected the same way.

The drift check is the honest one. There is no hosted model here and no local
model is assumed, so the drift check is skipped rather than faked — and a
skipped check closes no limitation and upholds no capability, which is exactly
what the registry is for.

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
- No model was called, no hosted candidate was run and no external channel was
  contacted.

## The acceptance

`src/assurance-acceptance.mjs` measures this rather than the prose: eighteen
stages, all passing, and every negative control fails — a claim with no gate
is refused, a capability may not be bound to a manual gate, a gate that did
not run proves nothing, a skipped gate proves nothing, a failed gate breaks a
capability, a limitation no check can close stays permanent, a check that
throws is a failed check, a check that cannot be read is a failed check, the
published ledger cannot be edited, a claim that changed its statement is
refused, an objective with no gate is refused, every published objective is
tied to a gate that runs, and a published ledger that was edited by hand is
detected.

Evidence: `assuranceExercised: true`, `claimTiedToAGate: true`,
`skippedGateProvesNothing: true`, `failedGateBreaksCapability: true`,
`manualLimitationNeverClosedByMachine: true`, `runsRecordedOnAChain: true`,
`suiteRunsOffline: true`, `objectiveTiedToAGate: true`,
`publishedLedgerCompared: true`, `publishedLedgerDriftDetected: true`,
`driftMeasured: false`,
`scheduleInvokedByThisRepository: false`, `modelCalls: 0`,
`worldChecked: false`, `externalChannelContacted: false`,
`hostedVerified: false`.

The release gate records it as
`a-claim-is-published-only-with-the-gate-that-would-close-it` and
`an-objective-is-published-only-with-a-gate-and-the-ledger-matches-the-record`.
