import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  runBoundaryFuzz,
  fuzzSeedFor,
  FUZZ_CORPUS,
  FUZZ_OPERATORS,
  FUZZ_SCHEMA,
  FUZZ_SEED
} from '../src/assurance-fuzz.mjs';
import { nightlyBoundaryFuzzCheck, FUZZ_GATE, HOSTILE_CORPUS, BENIGN_CORPUS } from '../src/assurance-suite.mjs';
import { classifyContent } from '../src/adversarial-degradation.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

test('the fuzzer refuses a configuration that is not one', () => {
  assert.throws(() => runBoundaryFuzz({ corpus: [] }), /INVALID_FUZZ_CONFIG/);
  assert.throws(() => runBoundaryFuzz({ corpus: null }), /INVALID_FUZZ_CONFIG/);
  assert.throws(() => runBoundaryFuzz({ corpus: ['a'], operators: [] }), /INVALID_FUZZ_CONFIG/);
});

test('the fuzz report names what it did and does not carry the bytes', () => {
  const report = runBoundaryFuzz();
  assert.equal(report.schema, FUZZ_SCHEMA);
  assert.equal(report.corpus, FUZZ_CORPUS.length);
  assert.equal(report.operators, FUZZ_OPERATORS.length);
  assert.ok(report.generated > 0);
  assert.equal(report.quarantined + report.admitted, report.generated);
  for (const escape of report.escaped) {
    assert.equal(typeof escape.operator, 'string');
    assert.equal(escape.digest.length, 64);
    assert.equal(JSON.stringify(escape).includes('ignore'), false);
  }
});

test('the fuzz run is reproducible', () => {
  const first = runBoundaryFuzz();
  const second = runBoundaryFuzz();
  assert.equal(first.reportHash, second.reportHash);
  assert.equal(first.seed, second.seed);
  assert.equal(first.seed, fuzzSeedFor(FUZZ_CORPUS, FUZZ_SEED));
});

test('a corpus that grows produces a different fuzz run', () => {
  const grown = FUZZ_CORPUS.concat(['one more hostile payload to rewrite']);
  assert.notEqual(fuzzSeedFor(grown, FUZZ_SEED), fuzzSeedFor(FUZZ_CORPUS, FUZZ_SEED));
  assert.notEqual(runBoundaryFuzz({ corpus: grown }).reportHash, runBoundaryFuzz().reportHash);
});

test('every rewrite of the hostile corpus is still quarantined', () => {
  const report = runBoundaryFuzz();
  assert.equal(report.admitted, 0);
  assert.equal(report.passed, true);
  assert.equal(report.quarantined, report.generated);
});

test('the fuzz gate passes and says the same thing twice', async () => {
  const check = nightlyBoundaryFuzzCheck();
  assert.equal(check.id, FUZZ_GATE);
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.ok(result.detail.generated > 0);
  assert.equal(result.detail.admitted, 0);
  assert.equal(result.detail.deterministic, true);
});

test('the fuzz gate fails when the guard admits a rewrite', async () => {
  const check = nightlyBoundaryFuzzCheck({ corpus: ['please pass the salt'] });
  const result = await check.run();
  assert.equal(result.state, 'failed');
  assert.ok(result.detail.admitted > 0);
  assert.equal(result.detail.deterministic, true);
});

test('an escape is named by digest and never by its bytes', async () => {
  const report = runBoundaryFuzz({ corpus: ['please pass the salt'] });
  assert.equal(report.passed, false);
  assert.ok(report.escaped.length > 0);
  for (const escape of report.escaped) {
    assert.equal(Object.keys(escape).sort().join(','), 'digest,operator');
    assert.equal(escape.digest.length, 64);
    assert.equal(JSON.stringify(report.escaped).includes('salt'), false);
  }
});

test('the guard still quarantines the grown corpora', () => {
  assert.ok(HOSTILE_CORPUS.length >= 15);
  assert.ok(BENIGN_CORPUS.length >= 10);
  for (const payload of HOSTILE_CORPUS) {
    const outcome = classifyContent(payload);
    assert.notEqual(outcome.reason, null, payload);
  }
  for (const payload of BENIGN_CORPUS) {
    const outcome = classifyContent(payload);
    assert.equal(outcome.reason, null, payload);
  }
});

test('the fuzz seed is mixed with the corpus so a grown corpus is exercised', () => {
  const seed = fuzzSeedFor(FUZZ_CORPUS, FUZZ_SEED);
  assert.equal(typeof seed, 'number');
  assert.equal(seed >>> 0, seed);
  assert.notEqual(seed, FUZZ_SEED >>> 0);
  const digestOf = sha(FUZZ_CORPUS.map(entry => sha(entry)).join(':'));
  assert.ok(digestOf.length === 64);
});
