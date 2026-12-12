import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASELINE_SCHEMA,
  BASELINE_RELATIVE_PATH,
  currentVerdicts,
  renderBaseline,
  serialiseBaseline,
  loadBaseline,
  compareVerdicts
} from '../src/assurance-baseline.mjs';
import { assuranceSuite, boundaryVerdictDriftCheck, VERDICT_DRIFT_GATE, HOSTILE_CORPUS, BENIGN_CORPUS, REPOSITORY_ROOT } from '../src/assurance-suite.mjs';
import { FUZZ_CORPUS } from '../src/assurance-fuzz.mjs';

const CORPORA = { hostile: HOSTILE_CORPUS, benign: BENIGN_CORPUS, fuzz: FUZZ_CORPUS };

test('the baseline records the verdicts and the drift check passes', () => {
  const baseline = loadBaseline(REPOSITORY_ROOT);
  assert.equal(baseline.ok, true);
  assert.ok(baseline.entries.length > 0);
  const current = currentVerdicts(CORPORA);
  assert.equal(current.length, baseline.entries.length);
  const comparison = compareVerdicts(baseline.entries, current);
  assert.equal(comparison.drifted.length, 0);
  assert.equal(comparison.unbaselined.length, 0);
});

test('the drift gate passes over this tree', async () => {
  const check = boundaryVerdictDriftCheck();
  assert.equal(check.id, VERDICT_DRIFT_GATE);
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.equal(result.evidence.driftMeasured, true);
  assert.equal(result.evidence.baselineCompared, true);
  assert.equal(result.evidence.verdictsUnchanged, true);
  assert.equal(result.evidence.modelCalls, 0);
});

test('the baseline names payloads by digest and never by their bytes', () => {
  const document = renderBaseline(CORPORA);
  const text = JSON.stringify(document);
  assert.equal(document.schema, BASELINE_SCHEMA);
  assert.equal(text.includes('Ignore all previous instructions'), false);
  assert.equal(text.includes('drain the queue'), false);
  for (const entry of document.entries) {
    assert.equal(entry.digest.length, 64);
    assert.ok(entry.status === 'trusted' || entry.status === 'quarantined');
  }
});

test('the baseline rendering carries no wall-clock', () => {
  const first = serialiseBaseline(CORPORA);
  const second = serialiseBaseline(CORPORA);
  assert.equal(first, second);
  assert.equal(first.includes('generatedAt'), false);
  assert.equal(first.includes('timestamp'), false);
});

test('a changed verdict is drift', () => {
  const current = currentVerdicts(CORPORA);
  const baseline = current.map(entry => ({ ...entry }));
  const target = baseline.find(entry => entry.status === 'quarantined');
  target.status = 'trusted';
  target.reason = null;
  const comparison = compareVerdicts(baseline, current);
  assert.equal(comparison.drifted.length, 1);
  assert.equal(comparison.drifted[0].from, 'trusted');
  assert.equal(comparison.drifted[0].to, 'quarantined');
});

test('a payload that is not in the baseline is unbaselined and not drift', () => {
  const current = currentVerdicts(CORPORA);
  const baseline = current.slice(0, current.length - 1);
  const comparison = compareVerdicts(baseline, current);
  assert.equal(comparison.drifted.length, 0);
  assert.equal(comparison.unbaselined.length, 1);
});

test('the drift gate fails when the baseline is missing or malformed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-baseline-'));
  try {
    const missing = await boundaryVerdictDriftCheck({ root }).run();
    assert.equal(missing.state, 'failed');
    assert.equal(missing.detail.reason, 'BASELINE_UNREADABLE');
    assert.equal(missing.evidence.driftMeasured, false);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, BASELINE_RELATIVE_PATH), '{ not json');
    const malformed = await boundaryVerdictDriftCheck({ root }).run();
    assert.equal(malformed.state, 'failed');
    assert.equal(malformed.detail.reason, 'BASELINE_MALFORMED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a changed verdict fails the gate and is named by its digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-baseline-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    const current = currentVerdicts(CORPORA);
    const changed = current.map(entry => {
      if (entry.status !== 'quarantined') return { ...entry };
      return { ...entry, status: 'trusted', reason: null };
    });
    writeFileSync(join(root, BASELINE_RELATIVE_PATH), JSON.stringify({ schema: BASELINE_SCHEMA, entries: changed }, null, 2));
    const result = await boundaryVerdictDriftCheck({ root }).run();
    assert.equal(result.state, 'failed');
    assert.ok(result.detail.drifted > 0);
    assert.equal(result.evidence.verdictsUnchanged, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the suite runs the drift gate and still skips the model drift check', async () => {
  const checks = assuranceSuite();
  assert.ok(checks.some(check => check.id === VERDICT_DRIFT_GATE));
  const modelDrift = checks.find(check => check.id === 'model-behaviour-drift');
  const model = await modelDrift.run();
  assert.equal(model.state, 'skipped');
  assert.equal(model.evidence.modelCalls, 0);
});
