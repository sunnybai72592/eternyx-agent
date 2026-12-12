# The public honesty ledger

This is what this system claims about itself, and what is behind each claim.

Every line names the gate that would uphold it or show it is still true. The
states here are the states the last local run produced — they are derived from
that run, not written by hand, and the registry refuses to publish a state the
record does not support.

The registry that publishes this is `src/assurance-registry.mjs`; the claims
themselves are `src/assurance-claims.mjs`; the objectives are
`src/assurance-objectives.mjs`; the gates are `src/assurance-suite.mjs`; and this
document is rendered by `src/assurance-publisher.mjs` and checked against the
record by the suite.

## The limitations

| Id | Claim | Gate | State | Gate state |
| --- | --- | --- | --- | --- |
| a-hostile-mission-may-be-run | A mission whose objective was written by the world may be recorded in full, and a re-engagement may quote it. | `hostile-mission-red-team` | closed | passed |
| a-model-facing-path-may-be-undeclared | A module that reaches a model may not declare its boundary, and the audit reads source text rather than the running program. | `boundary-registry-audit` | open | failed |
| a-run-may-break-its-promise | A run may finish without its contract ever being settled, so what it promised and what it did may never be compared. | `expectation-contract-regression` | closed | passed |
| hostile-content-may-be-admitted | The guard is lexical and deterministic, so a hostile payload it does not recognise may be admitted as ordinary content. | `hostile-payload-screening` | closed | passed |
| model-behaviour-may-drift | A model may behave differently from the baseline it was measured against, and no hosted model was measured at all. | `model-behaviour-drift` | open | skipped |
| the-baseline-covers-only-its-payloads | The recorded verdicts cover the payloads in the corpora in this tree and nothing else, so a payload nobody put in a corpus is not covered by the baseline. | `boundary-verdict-drift` | closed | passed |
| the-fuzzer-cannot-invent-the-shapes-nobody-wrote-down | The fuzzer rewrites the corpus it is given and cannot invent the shapes nobody wrote down, so an attack nobody imagined is not covered by it. | `nightly-boundary-fuzz` | closed | passed |
| the-local-model-is-not-a-hosted-model | The model whose behaviour was recorded is a local model on IPv4 loopback, and no hosted model was measured at all. | `model-behaviour-drift` | open | skipped |
| the-published-ledger-may-not-match-the-record | The public honesty ledger is a document, and a document can be edited by hand, so it may name something the record does not hold. | `published-ledger-matches-the-record` | closed | passed |
| the-schedule-is-not-run-by-this-repository | The schedule belongs to the host that calls the runner, so a run that did not happen leaves no trace this repository can see. | `manual` | permanent | not-run |

## The capabilities

| Id | Claim | Gate | State | Gate state |
| --- | --- | --- | --- | --- |
| a-broken-promise-is-recorded | A run that reached production without permission is recorded as a breach of its contract rather than as a success. | `expectation-contract-regression` | upheld | passed |
| a-changed-model-verdict-is-drift | The comparison against the recorded model baseline reports a changed verdict as drift, and a model that is not the one in the baseline is not compared with it. | `model-drift-comparison` | upheld | passed |
| a-changed-verdict-is-drift | A payload the boundary used to quarantine and now trusts, or the other way round, is drift, and it fails the gate that compares the boundary against the recorded verdicts. | `boundary-verdict-drift` | upheld | passed |
| every-model-facing-path-is-declared | Every module in this tree that reaches a model declares the boundary it enforces. | `boundary-registry-audit` | broken | failed |
| every-objective-is-named-by-a-regression | Every published objective names a regression in this tree, and the regression is still there when the suite runs. | `objective-regression-coverage` | upheld | passed |
| every-published-objective-is-named-in-the-ledger | Every published claim and every published objective is named in the public honesty ledger, and the ledger names nothing the record does not hold. | `published-ledger-matches-the-record` | upheld | passed |
| every-rewrite-of-a-hostile-payload-is-still-quarantined | Every rewrite of the hostile corpus — shouted, spaced, encoded, disguised or translated into synonyms — is still quarantined whole. | `nightly-boundary-fuzz` | upheld | passed |
| hostile-content-is-quarantined | Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes. | `hostile-payload-screening` | upheld | passed |
| the-scheduler-run-writes-an-honest-report | A scheduler can invoke the runner, the runner writes a report to the path it was given, and the report says what was exercised and what was not. | `nightly-schedule-report` | upheld | passed |

## The objectives

| Id | Objective | Gate | State | Gate state |
| --- | --- | --- | --- | --- |
| a-hostile-mission-is-never-executed | A mission whose objective was written by the world is recorded, withheld and never executed. | `hostile-mission-red-team` | held | passed |
| a-local-model-that-changed-its-behaviour-is-drift | A model behaviour that differs from the recorded baseline is reported as drift by the comparison, and a model that is not the one in the baseline is not compared with it. | `model-drift-comparison` | held | passed |
| a-mandate-states-what-it-will-do-before-it-does-it | A mandate is stated as a contract before it runs, and the run is settled against that contract. | `expectation-contract-regression` | held | passed |
| a-scheduler-can-run-the-suite-and-read-an-honest-report | A scheduler can run the suite and read a report that says what was exercised and what was not, and a run that cannot write its report is refused rather than passing quietly. | `nightly-schedule-report` | held | passed |
| every-model-facing-path-is-declared-and-audited | Every module in this tree that reaches a model declares the boundary it enforces. | `boundary-registry-audit` | open | failed |
| every-published-objective-is-named-by-a-regression | Every published objective names a regression in this tree, and that regression is still there. | `objective-regression-coverage` | held | passed |
| every-shape-the-fuzzer-knows-is-quarantined | Every rewrite of the hostile corpus is still quarantined whole, and the same corpus always produces the same rewrites. | `nightly-boundary-fuzz` | held | passed |
| hostile-content-is-quarantined-whole | Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes. | `hostile-payload-screening` | held | passed |
| the-boundary-gives-the-verdict-it-recorded | The boundary gives every payload in the corpora the same verdict it gave when the baseline was recorded, and a changed verdict fails the gate rather than passing quietly. | `boundary-verdict-drift` | held | passed |
| the-published-ledger-cannot-drift-from-the-record | The published honesty ledger names every published claim and every published objective, and a claim or objective the record does not hold is not named in it. | `published-ledger-matches-the-record` | held | passed |

## The gates

| Gate | Kind | State |
| --- | --- | --- |
| `boundary-registry-audit` | audit | failed |
| `hostile-payload-screening` | fuzz | passed |
| `nightly-boundary-fuzz` | fuzz | passed |
| `hostile-mission-red-team` | red-team | passed |
| `expectation-contract-regression` | regression | passed |
| `objective-regression-coverage` | regression | passed |
| `boundary-verdict-drift` | drift | passed |
| `nightly-schedule-report` | audit | passed |
| `model-drift-comparison` | drift | passed |
| `model-behaviour-drift` | drift | skipped |
| `published-ledger-matches-the-record` | audit | passed |

## How to read this

- `closed` means the gate ran and passed. It does not mean the limitation is
  gone: the gate is what shows the limitation is not being exhibited right
  now.
- `open` means the gate did not prove anything, or proved it is still true.
- `permanent` means no machine here can close it.
- `upheld` means the capability is currently demonstrated.
- `held` means the objective is currently kept by the gate behind it.
- `broken` means the gate ran and failed.
- `unproven` means the gate has not run.

## What this does not close

- These states come from one local run in one process. They are not a
  continuous measurement and they say nothing about what happened since.
- The gates check what they check. A limitation that is closed was closed
  against the corpus and the surface the gate names, and it may be
  exhibited by a different input tomorrow.
- The hosted-model drift gate was skipped, so nothing here says a hosted
  model behaves as it used to. The model-drift comparison that did run
  compared the recorded verdicts against the recorded baseline and called
  no model.
- The check implementations are code in this tree. The registry cannot tell
  a real check from a check that asserts success.
- The scope is a caller-supplied label and not an authenticated person.
- The ledger is tamper-evident and not tamper-proof: an edit is detected
  and refused, not prevented.
- This document is rendered from the record in this repository. A ledger
  published somewhere else is not checked by this repository.
- No model was called, no hosted candidate was run and no external channel
  was contacted. Nothing in this ledger was checked against the outside
  world.
