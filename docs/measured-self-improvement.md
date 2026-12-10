# Measured self-improvement

The repository could already say a candidate looked better, and it already
had a fixed regression suite. What it did not have was a benchmark whose
result could be *checked* before it was believed, or a rule for what counts
as an improvement at all.

`src/evolution-benchmark.mjs` is that rule.

## What the benchmark is

A benchmark compares two providers on the same cases, in the same order, and
reports a paired result:

- `baseline` — the provider that is already in production.
- `candidate` — the provider that wants to replace it.

Both providers must be different, and they are given the same prompts. A
result counts as a win only when the baseline did not already get it right, so
a candidate that ties everywhere has not improved no matter how many cases it
was run on.

## The held-out suite

The suite is `eternyx-evolution-heldout-v1`. It is fixed in source and it is
not the planner's public regression suite. Every report carries the suite
hash, so a report cannot later be presented as having been evaluated against
a different suite.

The cases are deterministic and entirely offline: eleven prompts with exact
expected answers, one of which expects a *refusal*. Refusing correctly is
passing; refusing incorrectly is not. A provider that throws is an *error*,
and an error is counted separately from a refusal because a system that
fails loudly and a system that declines are not the same thing.

Callers get a copy of the suite. Nobody may extend it at run time, because a
suite that can grow after the fact is not held out.

## The rules

A run produces a verdict with these rules, in order:

| Rule | Reason code |
| --- | --- |
| At least three paired observations | `INSUFFICIENT_PAIRED_OBSERVATIONS` |
| No case the baseline passed may be lost | `REGRESSION_DETECTED` |
| The candidate must win at least one case | `CANDIDATE_DID_NOT_IMPROVE` |
| The candidate must error strictly less often | `CANDIDATE_ERROR_NOT_LOWER` |

The no-regression rule is deliberately **stricter** than the Phase B
hypothesis gate. The gate accepts a candidate that wins more cases than it
loses. The benchmark treats any lost case as a regression and refuses the
candidate outright. A stricter local rule can only ever produce fewer
promotions, never more.

## The benchmark cannot promote anything

This is the part that matters. The module has no activation path, and
`promote()` refuses with `BENCHMARK_PROMOTION_LOCKED`.

What the benchmark produces is *evidence*:

```js
{
  source: 'evolution-benchmark',
  sourceHash: '<the suite hash>',
  metrics: {paired, candidateWins, candidateLosses, baselineError, candidateError}
}
```

That is exactly the shape the Phase B policy registry's hypothesis gate
expects. `toPolicyProposal(report, payload)` turns a report into the shape of
a proposal, and the registry then does the deciding:

- the registry's own gate evaluates the evidence and may refuse it
  (`INSUFFICIENT_PAIRED_EVIDENCE`, `CANDIDATE_DID_NOT_IMPROVE`,
  `CANDIDATE_ERROR_NOT_LOWER`);
- a human then confirms with the exact `APPROVE <reviewHash>` over the
  candidate's manifest.

So the chain is: the benchmark measures, the gate disposes, a human reviews.
The benchmark is never the last word.

## Report integrity

A report carries a hash of its own contents. `verifyReport(report)`
recomputes it and also checks that the suite hash is still the current one. A
report that was edited after the fact does not verify, and the evidence it
would give the registry is not accepted.

## The CLI

`src/evolution-benchmark-cli.mjs` is read-only:

```
node src/evolution-benchmark-cli.mjs suite                 # the held-out suite and its hash
node src/evolution-benchmark-cli.mjs verify report.json    # recompute a report's hash
node src/evolution-benchmark-cli.mjs evidence report.json  # the Phase B evidence it would produce
```

It cannot run a benchmark, because running one needs a baseline and a
candidate, and those are program arguments rather than operator commands.

## What this does not close

The suite is small, fixed and synthetic. It measures whether a provider
answers eleven deterministic questions the way the suite says it should; it
does not measure reasoning quality, cost, latency or robustness, and a
candidate that passes it may be worse at everything the suite does not ask.
The suite is also public in the source, so a candidate that was written with
the suite in view has effectively memorised it, and "held out" here means
"held out from the planner's regression suite", not "secret". Real
self-improvement needs a suite that the candidate cannot see and a set of
criteria that were not written by the same hand that wrote the candidate.
