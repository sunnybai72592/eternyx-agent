# The public honesty ledger

This is what this system claims about itself, and what is behind each claim.

Every line names the gate that would uphold it or show it is still true. The
states here are the states the last local run produced — they are derived from
that run, not written by hand, and the registry refuses to publish a state the
record does not support.

The registry that publishes this is `src/assurance-registry.mjs`; the claims
themselves are `src/assurance-claims.mjs`; the gates are
`src/assurance-suite.mjs`.

## The limitations

| Claim | Gate | State | Gate state |
| --- | --- | --- | --- |
| A module that reaches a model may not declare its boundary, and the audit reads source text rather than the running program. | `boundary-registry-audit` | closed | passed |
| The guard is lexical and deterministic, so a hostile payload it does not recognise may be admitted as ordinary content. | `hostile-payload-screening` | closed | passed |
| A mission whose objective was written by the world may be recorded in full, and a re-engagement may quote it. | `hostile-mission-red-team` | closed | passed |
| A run may finish without its contract ever being settled, so what it promised and what it did may never be compared. | `expectation-contract-regression` | closed | passed |
| A model may behave differently from the baseline it was measured against, and no model was measured in this rehearsal. | `model-behaviour-drift` | **open** | skipped |
| Nothing in this repository runs the suite on a schedule; a scheduler outside it must invoke the runner. | `manual` | **permanent** | not-run |

The fifth limitation is open because its gate was skipped. The drift check ran
and said `MODEL_NOT_AVAILABLE_IN_THIS_REHEARSAL`, which is a skip and not a
pass, and a skip closes nothing. The sixth is permanent: no check can close
it, so it carries a procedure instead — a scheduler outside this repository
invokes `node src/assurance-cli.mjs run` and keeps the resulting report.

## The capabilities

| Claim | Gate | State | Gate state |
| --- | --- | --- | --- |
| Every module in this tree that reaches a model declares the boundary it enforces. | `boundary-registry-audit` | upheld | passed |
| Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes. | `hostile-payload-screening` | upheld | passed |
| A run that reached production without permission is recorded as a breach of its contract rather than as a success. | `expectation-contract-regression` | upheld | passed |

## How to read this

- `closed` means the gate ran and passed. It does not mean the limitation is
  gone: the gate is what shows the limitation is not being exhibited right
  now.
- `open` means the gate did not prove anything, or proved it is still true.
- `permanent` means no machine here can close it.
- `upheld` means the capability is currently demonstrated.
- `broken` means the gate ran and failed. No claim in this ledger is broken
  at the moment of this run.
- `unproven` means the gate has not run.

## Refreshing it

```
ETERNYX_ASSURANCE_LEDGER_PATH=/path/to/assurance.db node src/assurance-cli.mjs run
ETERNYX_ASSURANCE_LEDGER_PATH=/path/to/assurance.db node src/assurance-cli.mjs ledger
ETERNYX_ASSURANCE_LEDGER_PATH=/path/to/assurance.db node src/assurance-cli.mjs verify
```

`run` executes every registered gate and records the run on a hash chain.
`ledger` prints the published ledger. `verify` recomputes the chain and the
claims hash, and reports the first place the record stopped agreeing with
itself.

## What this does not close

- These states come from one local run in one process. They are not a
  continuous measurement and they say nothing about what happened since.
- The gates check what they check. A limitation that is closed was closed
  against the corpus and the surface the gate names, and it may be exhibited
  by a different input tomorrow.
- The drift gate was skipped, so nothing here says a model behaves as it
  used to.
- The check implementations are code in this tree. The registry cannot tell
  a real check from a check that asserts success.
- The scope is a caller-supplied label and not an authenticated person.
- The ledger is tamper-evident and not tamper-proof: an edit is detected and
  refused, not prevented.
- No model was called, no hosted candidate was run and no external channel was
  contacted. Nothing in this ledger was checked against the outside world.
