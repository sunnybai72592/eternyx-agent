// The production-readiness verdict, exercised offline.
//
// The verdict is a pure function of flags, so it is fully testable without a
// network. What matters is that it cannot say ready by accident: every
// condition must be exactly true, a missing condition is a blocker, and the
// blockers are named so the answer to "why not yet" is a list.

import assert from 'node:assert/strict';
import test from 'node:test';
import { READINESS_CONDITIONS, READINESS_SCHEMA, deriveReadiness } from '../src/readiness.mjs';

test('the verdict is not ready when no flag is set, and every condition is a blocker', () => {
  const verdict = deriveReadiness({});
  assert.equal(verdict.schema, READINESS_SCHEMA);
  assert.equal(verdict.productionReady, false);
  assert.equal(verdict.blockers.length, READINESS_CONDITIONS.length);
  assert.deepEqual(verdict.met, []);
  for (const condition of verdict.conditions) {
    assert.equal(condition.met, false);
    assert.match(condition.reason, /^not met: /);
  }
});

test('a flag that is truthy but not exactly true does not meet its condition', () => {
  const verdict = deriveReadiness({ hostedDatabaseVerified: 'yes', tenantIsolationVerified: 1 });
  assert.equal(verdict.productionReady, false);
  assert.ok(verdict.blockers.includes('hosted-database'));
  assert.ok(verdict.blockers.includes('tenant-isolation'));
});

test('the verdict is ready only when every condition is exactly true', () => {
  const flags = Object.fromEntries(READINESS_CONDITIONS.map(condition => [condition.flag, true]));
  const verdict = deriveReadiness(flags);
  assert.equal(verdict.productionReady, true);
  assert.deepEqual(verdict.blockers, []);
  assert.equal(verdict.met.length, READINESS_CONDITIONS.length);
});

test('one missing condition keeps the verdict not ready and names the blocker', () => {
  const flags = Object.fromEntries(READINESS_CONDITIONS.map(condition => [condition.flag, true]));
  flags.pointInTimeRecoveryVerified = false;
  const verdict = deriveReadiness(flags);
  assert.equal(verdict.productionReady, false);
  assert.deepEqual(verdict.blockers, ['point-in-time-recovery']);
});

test('the verdict carries what it does not close', () => {
  const verdict = deriveReadiness({});
  assert.match(verdict.whatThisDoesNotClose, /What this does not close/);
});

test('the operator CLI forwards every condition flag and never drops one', async () => {
  // The CLI is the documented way an operator turns a gate report into a
  // verdict. If it forgets to read a flag, a condition that the gate proved
  // still reads as a blocker, so the verdict lies in the safe direction but is
  // wrong. Every condition must therefore be read, and the round trip through
  // the real process must show all of them met.
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/readiness-cli.mjs', import.meta.url), 'utf8'));
  for (const condition of READINESS_CONDITIONS) {
    assert.ok(source.includes(condition.flag + ': report.' + condition.flag), 'the CLI does not read ' + condition.flag);
  }
  const { spawnSync } = await import('node:child_process');
  const report = Object.fromEntries(READINESS_CONDITIONS.map(condition => [condition.flag, true]));
  const run = spawnSync(process.execPath, [new URL('../src/readiness-cli.mjs', import.meta.url).pathname], {
    input: JSON.stringify(report),
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
  const verdict = JSON.parse(run.stdout);
  assert.equal(verdict.productionReady, true);
  assert.deepEqual(verdict.blockers, []);
});

test('the operator CLI keeps the verdict false when a condition is absent from the report', async () => {
  const { spawnSync } = await import('node:child_process');
  const report = Object.fromEntries(
    READINESS_CONDITIONS.filter(condition => condition.id !== 'managed-point-in-time-restore').map(condition => [condition.flag, true])
  );
  const run = spawnSync(process.execPath, [new URL('../src/readiness-cli.mjs', import.meta.url).pathname], {
    input: JSON.stringify(report),
    encoding: 'utf8'
  });
  assert.equal(run.status, 1, 'a missing condition must exit non-zero');
  const verdict = JSON.parse(run.stdout);
  assert.equal(verdict.productionReady, false);
  assert.deepEqual(verdict.blockers, ['managed-point-in-time-restore']);
});

test('the operator CLI refuses bad input with a clear message and a distinct exit code', async () => {
  // An operator reads this at three in the morning, so a missing file or a
  // report that is not an object must be a message and exit code 2, not a
  // stack trace and not a verdict derived from nothing.
  const { spawnSync } = await import('node:child_process');
  const cli = new URL('../src/readiness-cli.mjs', import.meta.url).pathname;
  const missing = spawnSync(process.execPath, [cli, '/tmp/eternyx-no-such-report.json'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Could not read the report/);
  assert.equal(missing.stdout, '');
  for (const body of ['[]', 'null', '"a string"']) {
    const run = spawnSync(process.execPath, [cli], { input: body, encoding: 'utf8' });
    assert.equal(run.status, 2, body);
    assert.match(run.stderr, /not a release-gate report object/, body);
    assert.equal(run.stdout, '', body);
  }
});
