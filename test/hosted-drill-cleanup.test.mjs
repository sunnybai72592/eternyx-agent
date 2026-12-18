// The cleanup contract, and the regression that keeps it honest.
//
// Both hosted drills used to be able to report a successful completion even
// when their cleanup failed: the verdict was calculated *inside* the try
// block, and the cleanup happened in the `finally` afterwards. A drill that
// says "passed" while the database still holds its rows has claimed a state
// the database is not in.
//
// These tests pin the fix:
//   * the verdict is computed after the cleanup has run;
//   * a cleanup failure reports `failed`, `hostedVerified: false` and a
//     failed cleanup;
//   * only the drill's own records are deleted;
//   * the cleanup is verified by an independent read-back, not by the
//     delete's own return value.
//
// What this does not close: it proves the drills' bookkeeping, not the
// database's behaviour. The live evidence is the drill run against the real
// rehearsal database.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {finalizeDrillReport, runVerifiedCleanup} from '../src/hosted-drill-cleanup.mjs';

const missionDrillSource = readFileSync(join(root, 'src', 'hosted-mission-drill.mjs'), 'utf8');
const privilegeDrillSource = readFileSync(join(root, 'src', 'hosted-privilege-drill.mjs'), 'utf8');

// A client that answers what the test says and can be made to fail.
function fakeClient({ rows = [], failOn = null, failExecute = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(text, parameters = []) {
      calls.push({ text, parameters });
      if (failOn && text.includes(failOn)) throw Error('SIMULATED_CLEANUP_FAILURE');
      return { rows, rowCount: 0 };
    },
    async execute(text) {
      calls.push({ text, parameters: [] });
      if (failExecute) throw Error('SIMULATED_DROP_FAILURE');
      return { rows: [] };
    }
  };
}

test('a cleanup that fails is reported as failed, not as complete', async () => {
  const client = fakeClient({ failOn: 'delete from' });
  const result = await runVerifiedCleanup(client, {
    deletes: [{ label: 'missions', sql: 'delete from x', parameters: ['a'] }],
    verifications: [{ label: 'missions', sql: 'select count(*)::int as count from x', parameters: ['a'] }]
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.verified, false);
  assert.ok(result.reasons.some(reason => reason.includes('CLEANUP_STEP_FAILED')));
});

test('a delete that silently did nothing fails the cleanup on the read-back', async () => {
  // The delete reports success but the rows are still there. Only an
  // independent read-back catches this.
  const client = fakeClient({ rows: [{ count: 3 }] });
  const result = await runVerifiedCleanup(client, {
    deletes: [{ label: 'missions', sql: 'delete from x', parameters: ['a'] }],
    verifications: [{ label: 'missions', sql: 'select count(*)::int as count from x', parameters: ['a'] }]
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.verified, false);
  assert.equal(result.remaining, 3);
  assert.ok(result.reasons.some(reason => reason.includes('CLEANUP_LEFT_ROWS_missions_3')));
});

test('a verification that cannot be run fails the cleanup', async () => {
  const client = fakeClient({ failOn: 'count(*)' });
  const result = await runVerifiedCleanup(client, {
    deletes: [{ label: 'missions', sql: 'delete from x', parameters: ['a'] }],
    verifications: [{ label: 'missions', sql: 'select count(*)::int as count from x', parameters: ['a'] }]
  });
  assert.equal(result.status, 'failed');
  assert.ok(result.reasons.some(reason => reason.includes('CLEANUP_VERIFICATION_FAILED')));
});

test('a cleanup with no connection is a failure, not a silent pass', async () => {
  const result = await runVerifiedCleanup(null, { deletes: [{ label: 'x', sql: 'delete from x' }] });
  assert.equal(result.status, 'failed');
  assert.equal(result.verified, false);
  assert.ok(result.reasons.includes('NO_CONNECTION_FOR_CLEANUP'));
});

test('a schema that was not dropped fails the cleanup', async () => {
  const client = fakeClient({ rows: [{ count: 1 }] });
  const result = await runVerifiedCleanup(client, { drops: ['eternyx_agent_mission'] });
  assert.equal(result.status, 'failed');
  assert.ok(result.reasons.some(reason => reason.includes('CLEANUP_LEFT_SCHEMA')));
});

test('a clean cleanup passes and reports what it removed', async () => {
  const client = fakeClient({ rows: [{ count: 0 }] });
  const result = await runVerifiedCleanup(client, {
    deletes: [{ label: 'missions', sql: 'delete from x', parameters: ['a'] }],
    verifications: [{ label: 'missions', sql: 'select count(*)::int as count from x', parameters: ['a'] }],
    drops: ['eternyx_agent_mission']
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.verified, true);
  assert.equal(result.remaining, 0);
  assert.deepEqual(result.detail.droppedSchemas, ['eternyx_agent_mission']);
});

test('both hosted drills calculate their verdict after the cleanup', () => {
  for (const source of [missionDrillSource, privilegeDrillSource]) {
    // The verdict is not set inside the try block any more.
    assert.ok(!/report\.status = 'passed'/.test(source), 'the verdict must not be set before the cleanup');
    assert.ok(!/report\.hostedVerified = true/.test(source), 'hostedVerified must not be set before the cleanup');
    // It is calculated after the cleanup, and it depends on the cleanup.
    assert.ok(source.includes('finalizeDrillReport'));
    assert.ok(source.includes('runVerifiedCleanup'));
  }
});

test('a drill whose cleanup failed is a failed drill', () => {
  const report = { reasons: [], workCompleted: true, status: 'failed', hostedVerified: false };
  finalizeDrillReport(report, { status: 'failed', verified: false, reasons: ['CLEANUP_LEFT_ROWS_missions_3'] });
  assert.equal(report.status, 'failed');
  assert.equal(report.hostedVerified, false);
  assert.equal(report.cleanup, 'failed');
  assert.equal(report.cleanupVerified, false);
  assert.ok(report.reasons.includes('CLEANUP_LEFT_ROWS_missions_3'));
});

test('a drill whose work failed is a failed drill even with a clean cleanup', () => {
  const report = { reasons: [], workCompleted: false, status: 'failed', hostedVerified: false };
  finalizeDrillReport(report, { status: 'complete', verified: true, reasons: [] });
  assert.equal(report.status, 'failed');
  assert.equal(report.hostedVerified, false);
  assert.equal(report.cleanup, 'complete');
});

test('a drill whose work completed and whose cleanup completed has passed', () => {
  const report = { reasons: [], workCompleted: true, status: 'failed', hostedVerified: false };
  finalizeDrillReport(report, { status: 'complete', verified: true, reasons: [] });
  assert.equal(report.status, 'passed');
  assert.equal(report.hostedVerified, true);
});

test('both hosted drills delete only their own records and read the rows back', () => {
  for (const source of [missionDrillSource, privilegeDrillSource]) {
    assert.ok(source.includes('verifications:'), 'the cleanup must be verified by a read-back');
    assert.ok(source.includes('count(*)::int as count'));
  }
  // The mission drill deletes by its own scope, and its scope carries the
  // drill's own stamp, so it cannot delete another drill's rows.
  assert.ok(missionDrillSource.includes("scope = { actor: 'mission-drill-' + suffix"));
  assert.ok(missionDrillSource.includes('where actor=$1 and tenant=$2'));
  // The privilege drill deletes by its own stamp, never the whole table.
  assert.ok(privilegeDrillSource.includes('where actor like $1'));
  assert.ok(privilegeDrillSource.includes('where email like $1'));
  assert.ok(!privilegeDrillSource.includes('delete from ' + "' + MISSION_SCHEMA + '.missions;'"));
});
