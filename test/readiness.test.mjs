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
