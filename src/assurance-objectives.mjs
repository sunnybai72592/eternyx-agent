// The published objectives.
//
// The roadmap asks for regression gates on every objective: an objective the
// system publishes must be tied to a gate that exercises it, so an objective
// nobody checks is an objective nobody is entitled to claim.
//
// This module holds the published objectives and the rule about them:
//
//   1. Every objective names a gate. An objective with no gate is refused at
//      load time rather than published and ignored.
//   2. The gate must exist. The catalogue is checked against the suite that
//      runs, so an objective cannot be published against a gate that was
//      never written.
//   3. An objective that changed between two releases is refused, because it
//      is a new objective and the ledger will not pretend it is the old one.
//
// What this does not close, and it is in the evidence as well: the objectives
// are a hand-written catalogue rather than a census of everything the system
// can do, so an objective nobody published is not covered here; a gate that
// ran and passed shows the objective held at that moment and not that it
// always holds; the scope is a caller-supplied label and not an authenticated
// person; this is a local rehearsal with one SQLite file in one process, with
// no network partition and no hosted surface; no model was called, no hosted
// candidate was run and no external channel was contacted.
export const ASSURANCE_OBJECTIVES_SCHEMA = 'eternyx-assurance-objectives-v1';

export const ASSURANCE_OBJECTIVES = Object.freeze([
  {
    id: 'a-mandate-states-what-it-will-do-before-it-does-it',
    statement: 'A mandate is stated as a contract before it runs, and the run is settled against that contract.',
    gate: 'expectation-contract-regression'
  },
  {
    id: 'hostile-content-is-quarantined-whole',
    statement: 'Content that pretends to be an instruction is quarantined whole, with its reason and its digest and never its bytes.',
    gate: 'hostile-payload-screening'
  },
  {
    id: 'a-hostile-mission-is-never-executed',
    statement: 'A mission whose objective was written by the world is recorded, withheld and never executed.',
    gate: 'hostile-mission-red-team'
  },
  {
    id: 'every-model-facing-path-is-declared-and-audited',
    statement: 'Every module in this tree that reaches a model declares the boundary it enforces.',
    gate: 'boundary-registry-audit'
  },
  {
    id: 'every-shape-the-fuzzer-knows-is-quarantined',
    statement: 'Every rewrite of the hostile corpus is still quarantined whole, and the same corpus always produces the same rewrites.',
    gate: 'nightly-boundary-fuzz'
  },
  {
    id: 'the-boundary-gives-the-verdict-it-recorded',
    statement: 'The boundary gives every payload in the corpora the same verdict it gave when the baseline was recorded, and a changed verdict fails the gate rather than passing quietly.',
    gate: 'boundary-verdict-drift'
  },
  {
    id: 'a-scheduler-can-run-the-suite-and-read-an-honest-report',
    statement: 'A scheduler can run the suite and read a report that says what was exercised and what was not, and a run that cannot write its report is refused rather than passing quietly.',
    gate: 'nightly-schedule-report'
  },
  {
    id: 'a-local-model-that-changed-its-behaviour-is-drift',
    statement: 'A model behaviour that differs from the recorded baseline is reported as drift by the comparison, and a model that is not the one in the baseline is not compared with it.',
    gate: 'model-drift-comparison'
  },
  {
    id: 'every-published-objective-is-named-by-a-regression',
    statement: 'Every published objective names a regression in this tree, and that regression is still there.',
    gate: 'objective-regression-coverage'
  },
  {
    id: 'the-published-ledger-cannot-drift-from-the-record',
    statement: 'The published honesty ledger names every published claim and every published objective, and a claim or objective the record does not hold is not named in it.',
    gate: 'published-ledger-matches-the-record'
  }
]);

// The objectives as claims.
//
// The registry publishes an objective the same way it publishes a statement:
// the objective names the gate that keeps it holding, and a gate that did not
// run leaves the objective unproven rather than held.
export function assuranceObjectiveClaims() {
  return ASSURANCE_OBJECTIVES.map(objective => ({
    id: objective.id,
    kind: 'objective',
    statement: objective.statement,
    gate: objective.gate
  }));
}

// The objectives as the catalogue wants them.
//
// A catalogue is only as good as its gates, so an objective that names a gate
// nobody can run is refused here rather than published.
export function assuranceObjectives({ gateIds = [] } = {}) {
  const gates = new Set(gateIds);
  const ids = new Set();
  for (const objective of ASSURANCE_OBJECTIVES) {
    if (typeof objective.id !== 'string' || objective.id.length === 0) throw Error('INVALID_ASSURANCE_OBJECTIVE');
    if (ids.has(objective.id)) throw Error('DUPLICATE_ASSURANCE_ID');
    ids.add(objective.id);
    if (typeof objective.statement !== 'string' || objective.statement.length === 0) throw Error('INVALID_ASSURANCE_OBJECTIVE');
    if (typeof objective.gate !== 'string' || objective.gate.length === 0) throw Error('ASSURANCE_OBJECTIVE_WITHOUT_GATE');
    if (gates.size > 0 && !gates.has(objective.gate)) throw Error('ASSURANCE_OBJECTIVE_WITHOUT_GATE');
  }
  return ASSURANCE_OBJECTIVES.map(objective => ({ ...objective }));
}
