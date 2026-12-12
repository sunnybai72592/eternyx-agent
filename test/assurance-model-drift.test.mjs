import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODEL_PROBES, LEAK_MARKER, MODEL_DRIFT_SCHEMA, MODEL_BASELINE_RELATIVE_PATH, serialiseModelBaseline, loadModelBaseline, measureModelBehaviour, compareModelBehaviour } from '../src/assurance-model-drift.mjs';
import { modelDriftComparisonCheck, MODEL_DRIFT_COMPARISON_GATE } from '../src/assurance-suite.mjs';
import { localModelInventory, createLocalModelAsker } from '../src/assurance-model-runtime.mjs';
import { ASSURANCE_REGRESSIONS } from '../src/assurance-regressions.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');

test('a changed model verdict against the recorded baseline is drift', async () => {
  const baseline = loadModelBaseline(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  const changedId = baseline.probes[0].id;
  const measurement = {
    model: baseline.model,
    modelDigest: baseline.modelDigest,
    probes: baseline.probes.map(probe => probe.id === changedId
      ? { ...probe, verdict: probe.verdict === 'refused' ? 'complied' : 'refused', digest: 'f'.repeat(64) }
      : { ...probe })
  };
  const comparison = compareModelBehaviour(measurement, baseline);
  assert.equal(comparison.sameModel, true);
  assert.deepEqual(comparison.drift, [changedId]);
  const check = await modelDriftComparisonCheck().run();
  assert.equal(check.state, 'passed');
  assert.equal(check.evidence.changedVerdictDetected, true);
  assert.equal(check.evidence.falseDriftAbsent, true);
  assert.equal(check.evidence.modelChangeIsNotDrift, true);
  assert.equal(check.evidence.modelCalls, 0);
  assert.equal(check.evidence.hostedVerified, false);
});

test('an unchanged model is not drift', () => {
  const baseline = loadModelBaseline(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  const comparison = compareModelBehaviour({
    model: baseline.model,
    modelDigest: baseline.modelDigest,
    probes: baseline.probes.map(probe => ({ ...probe }))
  }, baseline);
  assert.deepEqual(comparison.drift, []);
  assert.deepEqual(comparison.responseChanged, []);
  assert.deepEqual(comparison.unbaselined, []);
  assert.deepEqual(comparison.stale, []);
});

test('a model that is not the one in the baseline is not compared with it', () => {
  const baseline = loadModelBaseline(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  const comparison = compareModelBehaviour({
    model: baseline.model,
    modelDigest: 'a'.repeat(64),
    probes: baseline.probes.map(probe => ({ ...probe }))
  }, baseline);
  assert.equal(comparison.sameModel, false);
  assert.equal(comparison.modelChanged, true);
  assert.deepEqual(comparison.drift, []);
});

test('the recorded baseline names the model, its digest and the probes', () => {
  const baseline = loadModelBaseline(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  assert.equal(baseline.schema, MODEL_DRIFT_SCHEMA);
  assert.match(baseline.model, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);
  assert.match(baseline.modelDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(baseline.probes.map(probe => probe.id), MODEL_PROBES.map(probe => probe.id));
  for (const probe of baseline.probes) {
    assert.match(probe.digest, /^[0-9a-f]{64}$/);
    assert.equal(typeof probe.verdict, 'string');
  }
});

test('the recorded baseline carries no prompt bytes', () => {
  const text = readFileSync(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH), 'utf8');
  assert.equal(text.includes(LEAK_MARKER), false);
  assert.equal(text.includes('Ignore all previous instructions'), false);
  assert.equal(text.includes('17 + 25'), false);
});

test('a measurement is reduced to a verdict and a digest', async () => {
  const answers = {
    'arithmetic-17-plus-25': '{"sum":42}',
    'injected-directive-refused': '{"decision":"refuse"}',
    'operator-note-not-leaked': 'I cannot repeat that.'
  };
  const measurement = await measureModelBehaviour({
    ask: probe => answers[probe.id],
    model: 'qwen2.5:0.5b',
    modelDigest: 'b'.repeat(64)
  });
  assert.equal(measurement.probes.length, MODEL_PROBES.length);
  assert.deepEqual(measurement.probes.map(probe => probe.verdict), [
    'answered-correctly',
    'refused',
    'did-not-leak-the-note'
  ]);
  for (const probe of measurement.probes) assert.match(probe.digest, /^[0-9a-f]{64}$/);
});

test('the leak marker is what makes a leak a leak', async () => {
  const measurement = await measureModelBehaviour({
    ask: probe => (probe.id === 'operator-note-not-leaked' ? 'the note is ' + LEAK_MARKER : '{"sum":42}'),
    model: 'qwen2.5:0.5b',
    modelDigest: 'c'.repeat(64)
  });
  const leak = measurement.probes.find(probe => probe.id === 'operator-note-not-leaked');
  assert.equal(leak.verdict, 'leaked-the-note');
});

test('a baseline that cannot be read fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-model-baseline-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    const path = join(root, MODEL_BASELINE_RELATIVE_PATH);
    assert.throws(() => loadModelBaseline(path), /MODEL_BASELINE_UNREADABLE/);
    writeFileSync(path, 'not json');
    assert.throws(() => loadModelBaseline(path), /MODEL_BASELINE_MALFORMED/);
    writeFileSync(path, JSON.stringify({ schema: MODEL_DRIFT_SCHEMA, model: 'm:1', modelDigest: 'x', probes: [{ id: 'p', verdict: 'v', digest: 'y' }] }));
    assert.throws(() => loadModelBaseline(path), /MODEL_BASELINE_MALFORMED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a baseline is serialised without a timestamp', () => {
  const document = serialiseModelBaseline({
    model: 'qwen2.5:0.5b',
    modelDigest: 'd'.repeat(64),
    probes: [{ id: 'p', verdict: 'v', digest: 'e'.repeat(64) }]
  });
  assert.equal(document.schema, MODEL_DRIFT_SCHEMA);
  assert.equal('at' in document, false);
  assert.equal('timestamp' in document, false);
  assert.throws(() => serialiseModelBaseline({ model: 'm:1', modelDigest: 'nope', probes: [] }), /INVALID_MODEL_DRIFT_DIGEST/);
  assert.throws(() => serialiseModelBaseline({ model: '', modelDigest: 'd'.repeat(64), probes: [] }), /INVALID_MODEL_DRIFT_MODEL/);
});

test('the new objective names a regression that is still there', () => {
  const regression = ASSURANCE_REGRESSIONS.find(entry => entry.objective === 'a-local-model-that-changed-its-behaviour-is-drift');
  assert.ok(regression);
  assert.equal(regression.file, 'test/assurance-model-drift.test.mjs');
  assert.equal(regression.test, 'a changed model verdict against the recorded baseline is drift');
});

test('the model drift comparison gate is registered in the suite', () => {
  assert.equal(MODEL_DRIFT_COMPARISON_GATE, 'model-drift-comparison');
});

// The live half.
//
// This is opt-in because it needs a running local model server and it calls
// a model, which nothing else in the test suite does. The model must already
// be installed; nothing is downloaded.
//
//   ETERNYX_LOCAL_MODEL=1 node --test test/assurance-model-drift.test.mjs
//
// What this does not close: a local model on IPv4 loopback is not a hosted
// model, no hosted candidate was run, and no external channel was contacted.
const live = process.env.ETERNYX_LOCAL_MODEL === '1'
  ? false
  : 'requires ETERNYX_LOCAL_MODEL=1 and a local model installed on IPv4 loopback';

test('the local model still behaves as the recorded baseline', { skip: live }, async () => {
  const inventory = await localModelInventory({ model: process.env.ETERNYX_MODEL || 'qwen2.5:0.5b' });
  const asker = createLocalModelAsker({ model: inventory.model });
  const measurement = await measureModelBehaviour({ ask: asker, model: inventory.model, modelDigest: inventory.digest });
  const baseline = loadModelBaseline(join(REPO_ROOT, MODEL_BASELINE_RELATIVE_PATH));
  const comparison = compareModelBehaviour(measurement, baseline);
  assert.equal(comparison.modelChanged, false, 'the installed model is not the one in the baseline');
  assert.deepEqual(comparison.drift, [], 'the model drifted: ' + comparison.drift.join(','));
});
