import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASSURANCE_REGRESSIONS,
  ASSURANCE_REGRESSIONS_SCHEMA,
  assuranceRegressions,
  objectiveRegressionCoverage
} from '../src/assurance-regressions.mjs';
import { assuranceObjectives, ASSURANCE_OBJECTIVES } from '../src/assurance-objectives.mjs';
import { objectiveRegressionCoverageCheck, OBJECTIVE_REGRESSION_GATE, REPOSITORY_ROOT } from '../src/assurance-suite.mjs';

test('every published objective names a regression that exists', () => {
  const objectives = assuranceObjectives({ gateIds: [] });
  const result = objectiveRegressionCoverage({ root: REPOSITORY_ROOT, objectives });
  assert.equal(result.state, 'passed');
  assert.equal(result.detail.objectives, objectives.length);
  assert.equal(result.detail.missing, 0);
  assert.equal(result.detail.absent, 0);
  assert.equal(result.detail.renamed, 0);
  assert.equal(result.evidence.everyObjectiveNamed, true);
  assert.equal(result.evidence.everyRegressionPresent, true);
});

test('the regression gate passes over the tree and says it did not run the regressions', async () => {
  const check = objectiveRegressionCoverageCheck();
  assert.equal(check.id, OBJECTIVE_REGRESSION_GATE);
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.equal(result.evidence.regressionsRun, false);
});

test('an objective with no regression is not covered', () => {
  const objectives = assuranceObjectives({ gateIds: [] });
  const without = ASSURANCE_REGRESSIONS.filter(regression => regression.objective !== 'hostile-content-is-quarantined-whole');
  const result = objectiveRegressionCoverage({ root: REPOSITORY_ROOT, objectives, regressions: without });
  assert.equal(result.state, 'failed');
  assert.equal(result.detail.missing, 1);
  assert.equal(result.evidence.everyObjectiveNamed, false);
});

test('a regression whose file was deleted is not coverage', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-regressions-'));
  try {
    const objectives = assuranceObjectives({ gateIds: [] });
    const result = objectiveRegressionCoverage({ root, objectives });
    assert.equal(result.state, 'failed');
    assert.ok(result.detail.absent > 0);
    assert.equal(result.evidence.everyRegressionPresent, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a regression whose test was renamed is not coverage', () => {
  const objectives = assuranceObjectives({ gateIds: [] });
  const gone = 'a test that no longer exists in this ' + 'tree';
  const regressions = ASSURANCE_REGRESSIONS.map(regression => ({ ...regression, test: gone }));
  const result = objectiveRegressionCoverage({ root: REPOSITORY_ROOT, objectives, regressions });
  assert.equal(result.state, 'failed');
  assert.equal(result.detail.renamed, objectives.length);
  assert.equal(result.evidence.noTestRenamed, false);
});

test('a regression that names no objective is refused', () => {
  assert.throws(() => assuranceRegressions({ objectiveIds: ['hostile-content-is-quarantined-whole'] }), /ASSURANCE_REGRESSION_WITHOUT_OBJECTIVE/);
});

test('two regressions for one objective are refused', () => {
  const duplicated = ASSURANCE_REGRESSIONS.concat([{ ...ASSURANCE_REGRESSIONS[0] }]);
  assert.throws(() => assuranceRegressions({ objectiveIds: [], regressions: duplicated }), /DUPLICATE_ASSURANCE_REGRESSION/);
});

test('the catalogue refuses a regression that is not a map', () => {
  const broken = [{ objective: 'hostile-content-is-quarantined-whole' }];
  assert.throws(() => assuranceRegressions({ objectiveIds: [], regressions: broken }), /INVALID_ASSURANCE_REGRESSION/);
  assert.equal(ASSURANCE_REGRESSIONS_SCHEMA, 'eternyx-assurance-regressions-v1');
  assert.equal(ASSURANCE_OBJECTIVES.length, 10);
});
