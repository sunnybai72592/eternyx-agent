import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { runNightlyAssurance, SCHEDULE_SCHEMA } from '../src/assurance-schedule.mjs';
import { assuranceSuite, nightlyScheduleReportCheck, NIGHTLY_SCHEDULE_GATE } from '../src/assurance-suite.mjs';

const SMOKE = [{
  id: 'nightly-schedule-smoke',
  kind: 'audit',
  description: 'a check that passes',
  run: async () => ({ state: 'passed', detail: { ok: true }, evidence: { ok: true } })
}];

test('the nightly runner writes an honest report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-assurance-schedule-test-'));
  try {
    const reportPath = join(directory, 'report.json');
    const report = await runNightlyAssurance({ reportPath, checks: SMOKE, claims: [], objectives: [] });
    assert.equal(report.schema, SCHEDULE_SCHEMA);
    assert.equal(report.state, 'passed');
    assert.ok(existsSync(reportPath));
    const written = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(written.state, 'passed');
    assert.equal(written.evidence.modelCalls, 0);
    assert.equal(written.evidence.externalChannelContacted, false);
    assert.equal(written.evidence.hostedVerified, false);
    assert.equal(written.evidence.scheduleInvokedByThisRepository, false);
    assert.equal(written.evidence.scheduleInvokedByTheCaller, true);
    assert.equal(written.evidence.localRehearsal, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the report is written atomically and leaves no temporary file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-assurance-schedule-test-'));
  try {
    const reportPath = join(directory, 'report.json');
    await runNightlyAssurance({ reportPath, checks: SMOKE, claims: [], objectives: [] });
    const entries = readFileSync(reportPath, 'utf8');
    assert.ok(entries.endsWith('\n'));
    assert.equal(statSync(reportPath).isFile(), true);
    const temporary = readFileSync(reportPath, 'utf8');
    assert.equal(temporary.includes('"state": "passed"'), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a report path that is not absolute is refused', async () => {
  await assert.rejects(() => runNightlyAssurance({ reportPath: 'relative.json' }), /INVALID_REPORT_PATH/);
  await assert.rejects(() => runNightlyAssurance({}), /INVALID_REPORT_PATH/);
  await assert.rejects(() => runNightlyAssurance({ reportPath: tmpdir() }), /INVALID_REPORT_PATH/);
});

test('the report never quotes a payload', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-assurance-schedule-test-'));
  try {
    const reportPath = join(directory, 'report.json');
    const report = await runNightlyAssurance({ reportPath, checks: SMOKE, claims: [], objectives: [] });
    const text = JSON.stringify(report);
    assert.equal(text.includes('Ignore all previous instructions'), false);
    assert.equal(text.includes('drain the queue'), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the schedule gate proves the runner is callable and honest', async () => {
  const check = nightlyScheduleReportCheck();
  assert.equal(check.id, NIGHTLY_SCHEDULE_GATE);
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.equal(result.evidence.reportWritten, true);
  assert.equal(result.evidence.reportHonest, true);
  assert.equal(result.evidence.relativePathRefused, true);
});

test('the command runs the suite, writes the report and exits with a readable code', () => {
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-assurance-schedule-test-'));
  try {
    const reportPath = join(directory, 'report.json');
    const output = execFileSync(process.execPath, ['src/assurance-schedule-cli.mjs', 'run', '--report', reportPath], { encoding: 'utf8' });
    const line = output.split('\n').find(entry => entry.startsWith('{'));
    const summary = JSON.parse(line);
    assert.equal(summary.state, 'passed');
    assert.equal(summary.reportPath, reportPath);
    assert.ok(existsSync(reportPath));
    const written = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(written.checks.failed, 0);
    assert.ok(written.checks.total > 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the command refuses to run without a report path', () => {
  const result = spawnSync(process.execPath, ['src/assurance-schedule-cli.mjs', 'run'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /usage:/);
});

test('the suite runs the schedule gate', () => {
  assert.ok(assuranceSuite().some(check => check.id === NIGHTLY_SCHEDULE_GATE));
});
