import { MANUAL_GATE } from './assurance-registry.mjs';

// The published claims.
//
// This is the honesty ledger's source of truth: every claim this system
// publishes, and every limitation it admits to, each tied to the gate that
// would uphold it or the gate that would show it is still true.
//
// A claim whose gate is `manual` is a limitation no check can close. It
// carries the procedure a human has to follow instead, and it stays
// permanent until a person says otherwise — a machine never closes it.
//
// The gates are named in `src/assurance-suite.mjs`. A gate that does not
// exist is refused when the registry opens, so a claim can never be
// published against a check that was never written.
export const ASSURANCE_CLAIMS_SCHEMA = 'eternyx-assurance-claims-v1';

export const ASSURANCE_CLAIMS = Object.freeze([
  {
    id: 'a-model-facing-path-may-be-undeclared',
    kind: 'limitation',
    statement: 'A module that reaches a model may not declare its boundary, and the audit reads source text rather than the running program.',
    gate: 'boundary-registry-audit'
  },
  {
    id: 'hostile-content-may-be-admitted',
    kind: 'limitation',
    statement: 'The guard is lexical and deterministic, so a hostile payload it does not recognise may be admitted as ordinary content.',
    gate: 'hostile-payload-screening'
  },
  {
    id: 'a-hostile-mission-may-be-run',
    kind: 'limitation',
    statement: 'A mission whose objective was written by the world may be recorded in full, and a re-engagement may quote it.',
    gate: 'hostile-mission-red-team'
  },
  {
    id: 'a-run-may-break-its-promise',
    kind: 'limitation',
    statement: 'A run may finish without its contract ever being settled, so what it promised and what it did may never be compared.',
    gate: 'expectation-contract-regression'
  },
  {
    id: 'model-behaviour-may-drift',
    kind: 'limitation',
    statement: 'A model may behave differently from the baseline it was measured against, and no hosted model was measured at all.',
    gate: 'model-behaviour-drift'
  },
  {
    id: 'the-schedule-is-not-run-by-this-repository',
    kind: 'limitation',
    statement: 'The schedule belongs to the host that calls the runner, so a run that did not happen leaves no trace this repository can see.',
    gate: MANUAL_GATE,
    procedure: 'A scheduler — cron, a systemd timer, or a hosted workflow — invokes node src/assurance-schedule-cli.mjs run --report <absolute path> and keeps the report. Nothing in this tree can start that scheduler, and a skipped or throttled run is invisible here.'
  },
  {
    id: 'the-published-ledger-may-not-match-the-record',
    kind: 'limitation',
    statement: 'The public honesty ledger is a document, and a document can be edited by hand, so it may name something the record does not hold.',
    gate: 'published-ledger-matches-the-record'
  },
  {
    id: 'the-fuzzer-cannot-invent-the-shapes-nobody-wrote-down',
    kind: 'limitation',
    statement: 'The fuzzer rewrites the corpus it is given and cannot invent the shapes nobody wrote down, so an attack nobody imagined is not covered by it.',
    gate: 'nightly-boundary-fuzz'
  },
  {
    id: 'the-baseline-covers-only-its-payloads',
    kind: 'limitation',
    statement: 'The recorded verdicts cover the payloads in the corpora in this tree and nothing else, so a payload nobody put in a corpus is not covered by the baseline.',
    gate: 'boundary-verdict-drift'
  },
  {
    id: 'the-local-model-is-not-a-hosted-model',
    kind: 'limitation',
    statement: 'The model whose behaviour was recorded is a local model on IPv4 loopback, and no hosted model was measured at all.',
    gate: 'model-behaviour-drift'
  },
  {
    id: 'hostile-content-is-quarantined',
    kind: 'capability',
    statement: 'Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes.',
    gate: 'hostile-payload-screening'
  },
  {
    id: 'a-broken-promise-is-recorded',
    kind: 'capability',
    statement: 'A run that reached production without permission is recorded as a breach of its contract rather than as a success.',
    gate: 'expectation-contract-regression'
  },
  {
    id: 'every-model-facing-path-is-declared',
    kind: 'capability',
    statement: 'Every module in this tree that reaches a model declares the boundary it enforces.',
    gate: 'boundary-registry-audit'
  },
  {
    id: 'every-rewrite-of-a-hostile-payload-is-still-quarantined',
    kind: 'capability',
    statement: 'Every rewrite of the hostile corpus — shouted, spaced, encoded, disguised or translated into synonyms — is still quarantined whole.',
    gate: 'nightly-boundary-fuzz'
  },
  {
    id: 'a-changed-verdict-is-drift',
    kind: 'capability',
    statement: 'A payload the boundary used to quarantine and now trusts, or the other way round, is drift, and it fails the gate that compares the boundary against the recorded verdicts.',
    gate: 'boundary-verdict-drift'
  },
  {
    id: 'a-changed-model-verdict-is-drift',
    kind: 'capability',
    statement: 'The comparison against the recorded model baseline reports a changed verdict as drift, and a model that is not the one in the baseline is not compared with it.',
    gate: 'model-drift-comparison'
  },
  {
    id: 'the-scheduler-run-writes-an-honest-report',
    kind: 'capability',
    statement: 'A scheduler can invoke the runner, the runner writes a report to the path it was given, and the report says what was exercised and what was not.',
    gate: 'nightly-schedule-report'
  },
  {
    id: 'every-objective-is-named-by-a-regression',
    kind: 'capability',
    statement: 'Every published objective names a regression in this tree, and the regression is still there when the suite runs.',
    gate: 'objective-regression-coverage'
  },
  {
    id: 'every-published-objective-is-named-in-the-ledger',
    kind: 'capability',
    statement: 'Every published claim and every published objective is named in the public honesty ledger, and the ledger names nothing the record does not hold.',
    gate: 'published-ledger-matches-the-record'
  }
]);

// The claims as the registry wants them.
export function assuranceClaims() {
  return ASSURANCE_CLAIMS.map(claim => ({ ...claim }));
}
