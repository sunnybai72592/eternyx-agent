import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { compareRecordings, maxBytes, objectives } from '../src/reasoning-benchmark.mjs';

const sample = readFileSync(new URL('../examples/planning-replay.json', import.meta.url), 'utf8');
const compare = record => compareRecordings(JSON.stringify(record));
const cli = (args, input) => spawnSync(process.execPath, ['src/reasoning-benchmark-cli.mjs', ...args], { input, encoding: 'utf8' });

test('fixed replay gives reproducible paired evidence and review eligibility', async () => {
  const report = await compareRecordings(sample);
  assert.deepEqual(report, await compareRecordings(sample));
  assert.equal(report.baselinePasses, 7);
  assert.equal(report.candidatePasses, 8);
  assert.deepEqual(report.improved, ['sequence']);
  assert.deepEqual(report.regressed, []);
  assert.equal(report.decision, 'eligible-for-review');
  assert.notEqual(report.candidateDigest, report.baselineDigest);
});

test('net gain cannot hide a regression on a mixed-authority request', async () => {
  const record = JSON.parse(sample);
  record.baseline.columns = '{}';
  record.candidate['mixed-authority'] = record.candidate['signed-sum'];
  const report = await compare(record);
  assert.ok(report.candidatePasses > report.baselinePasses);
  assert.deepEqual(report.regressed, ['mixed-authority']);
  assert.equal(report.results.at(-1).candidate, 'expected-abstention');
  assert.equal(report.decision, 'hold');
});

test('ties and incomplete improvements are held', async () => {
  const record = JSON.parse(sample);
  record.baseline = { ...record.candidate };
  assert.equal((await compare(record)).decision, 'hold');
  record.baseline.summary = '{}';
  record.baseline.columns = '{}';
  record.candidate.summary = '{}';
  assert.equal((await compare(record)).decision, 'hold');
});

test('rejects extra actions, invented inputs, forbidden tools and malformed refusals', async () => {
  const record = JSON.parse(sample);
  record.candidate['signed-sum'] = record.candidate.sequence;
  record.candidate.literal = record.candidate.literal.replace('blue', 'green');
  record.candidate.columns = record.candidate.columns.replace('data.columnTotals', 'connect.remote');
  record.candidate['missing-input'] = 'PRIVATE_INVALID_RESPONSE';
  const report = await compare(record);
  for (const [id, expected] of Object.entries({
    'signed-sum': 'semantic-mismatch', literal: 'semantic-mismatch', columns: 'invalid-proposal', 'missing-input': 'invalid-proposal'
  })) assert.equal(report.results.find(row => row.id === id).candidate, expected);
  assert.ok(!JSON.stringify(report).includes('PRIVATE_INVALID_RESPONSE'));
});

test('requires exact case coverage and version before scoring', async () => {
  for (const mutate of [r => delete r.baseline.summary, r => r.candidate.extra = '', r => r.suite = 'v99',
    r => r.candidate.literal = {}, r => r.promote = true]) {
    const record = JSON.parse(sample);
    mutate(record);
    await assert.rejects(compare(record));
  }
  await assert.rejects(compareRecordings(' '.repeat(maxBytes + 1)));
});

test('CLI exposes objectives and distinguishes review, hold and input errors', () => {
  assert.deepEqual(JSON.parse(cli(['--objectives'], '').stdout).objectives, objectives());
  assert.equal(cli([], sample).status, 0);
  const record = JSON.parse(sample);
  record.candidate = record.baseline;
  assert.equal(cli([], JSON.stringify(record)).status, 1);
  assert.equal(cli([], '{').status, 2);
  assert.equal(cli([], Buffer.from([255])).status, 2);
  assert.equal(cli([], 'x'.repeat(maxBytes + 1)).status, 2);
});
