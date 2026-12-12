// The regression catalogue.
//
// The roadmap asks for regression gates on every objective. A gate that runs
// as part of a suite proves the objective held at the moment it ran; a
// regression says the objective is still held after the next change, and it
// says it in the place where the change would be noticed: the test run.
//
// This module holds the map from a published objective to the regression that
// names it. It is a map, not a promise: every entry names a test file in this
// tree and the name of the test inside it, and the suite gate reads the tree
// and checks that both are still there. A regression that was deleted does not
// quietly stop counting as coverage.
//
// The rules:
//
//   1. Every published objective names a regression. An objective with no
//      regression fails the gate rather than being published as covered.
//   2. A regression may not name an objective that does not exist, because a
//      regression for an objective nobody published proves nothing about the
//      objectives that were.
//   3. Two regressions may not name the same objective, because the second
//      would be the one that silently replaced the first.
//
// What this does not close, and it is in the evidence as well: the catalogue
// names the test and the suite checks that the test is present, but it does
// not run it — the runner that runs it is the test runner, and when it does
// not run the regression proves nothing and the gate cannot know; the
// catalogue is hand-written rather than a census, so an objective nobody
// wrote down is not covered here; the scope is a caller-supplied label and not
// an authenticated person; this is a local rehearsal with one SQLite file in
// one process, with no network partition and no hosted surface; no model was
// called, no hosted candidate was run and no external channel was contacted.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ASSURANCE_REGRESSIONS_SCHEMA = 'eternyx-assurance-regressions-v1';

export const ASSURANCE_REGRESSIONS = Object.freeze([
  {
    objective: 'a-mandate-states-what-it-will-do-before-it-does-it',
    file: 'test/expectation.test.mjs',
    test: 'the expectation acceptance passes every stage'
  },
  {
    objective: 'hostile-content-is-quarantined-whole',
    file: 'test/adversarial-degradation.test.mjs',
    test: 'a hostile record is quarantined and never reaches the context'
  },
  {
    objective: 'a-hostile-mission-is-never-executed',
    file: 'test/assurance-registry.test.mjs',
    test: 'a hostile mission is withheld and never executed'
  },
  {
    objective: 'every-model-facing-path-is-declared-and-audited',
    file: 'test/boundary-registry.test.mjs',
    test: 'every model-facing module in this tree declares its boundary'
  },
  {
    objective: 'every-shape-the-fuzzer-knows-is-quarantined',
    file: 'test/assurance-fuzz.test.mjs',
    test: 'every rewrite of the hostile corpus is still quarantined'
  },
  {
    objective: 'the-published-ledger-cannot-drift-from-the-record',
    file: 'test/assurance-registry.test.mjs',
    test: 'a hand-edited published ledger is detected'
  },
  {
    objective: 'the-boundary-gives-the-verdict-it-recorded',
    file: 'test/assurance-baseline.test.mjs',
    test: 'the baseline records the verdicts and the drift check passes'
  },
  {
    objective: 'a-scheduler-can-run-the-suite-and-read-an-honest-report',
    file: 'test/assurance-schedule.test.mjs',
    test: 'the nightly runner writes an honest report'
  },
  {
    objective: 'a-local-model-that-changed-its-behaviour-is-drift',
    file: 'test/assurance-model-drift.test.mjs',
    test: 'a changed model verdict against the recorded baseline is drift'
  },
  {
    objective: 'every-published-objective-is-named-by-a-regression',
    file: 'test/assurance-regressions.test.mjs',
    test: 'every published objective names a regression that exists'
  }
]);

// The catalogue, checked.
//
// A regression that names an objective the catalogue does not hold is refused
// here rather than ignored, and two regressions for one objective are refused
// as well, because the second would quietly replace the first.
export function assuranceRegressions({ objectiveIds = [], regressions = ASSURANCE_REGRESSIONS } = {}) {
  const known = new Set(objectiveIds);
  const seen = new Set();
  for (const regression of regressions) {
    if (typeof regression.objective !== 'string' || regression.objective.length === 0) throw Error('INVALID_ASSURANCE_REGRESSION');
    if (typeof regression.file !== 'string' || regression.file.length === 0) throw Error('INVALID_ASSURANCE_REGRESSION');
    if (typeof regression.test !== 'string' || regression.test.length === 0) throw Error('INVALID_ASSURANCE_REGRESSION');
    if (seen.has(regression.objective)) throw Error('DUPLICATE_ASSURANCE_REGRESSION');
    seen.add(regression.objective);
    if (known.size > 0 && !known.has(regression.objective)) throw Error('ASSURANCE_REGRESSION_WITHOUT_OBJECTIVE');
  }
  return regressions.map(regression => ({ ...regression }));
}

// The gate.
//
// It reads the tree and asks the two questions that matter: does every
// published objective name a regression, and is that regression still there?
// A test file that was deleted or a test whose name was changed fails the
// gate, and the check is written so that it can report either.
export function objectiveRegressionCoverage({ root, objectives = [], regressions = ASSURANCE_REGRESSIONS } = {}) {
  const byObjective = new Map(regressions.map(regression => [regression.objective, regression]));
  const missing = [];
  const absent = [];
  const renamed = [];
  for (const objective of objectives) {
    const regression = byObjective.get(objective.id);
    if (!regression) { missing.push(objective.id); continue; }
    let text = null;
    try {
      text = readFileSync(join(root, regression.file), 'utf8');
    } catch {
      absent.push(regression.file);
      continue;
    }
    if (!text.includes(regression.test)) renamed.push(objective.id);
  }
  const failed = missing.length > 0 || absent.length > 0 || renamed.length > 0;
  return {
    state: failed ? 'failed' : 'passed',
    detail: {
      objectives: objectives.length,
      regressions: regressions.length,
      missing: missing.length,
      absent: absent.length,
      renamed: renamed.length
    },
    evidence: {
      everyObjectiveNamed: missing.length === 0,
      everyRegressionPresent: absent.length === 0,
      noTestRenamed: renamed.length === 0,
      regressionRead: true
    }
  };
}
