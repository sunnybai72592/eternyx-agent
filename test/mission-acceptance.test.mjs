import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runMissionAcceptance,
  runMissionRecoveryDrill,
  acceptMissionEndToEnd,
  ACCEPTANCE_MISSION,
  MISSION_ACCEPTANCE_SCHEMA,
  RECOVERY_DRILL_SCHEMA
} from '../src/mission-acceptance.mjs';

function scratch() {
  return mkdtempSync(join(tmpdir(), 'eternyx-mission-acceptance-test-'));
}

test('a mission is accepted end to end, through every subsystem it touches', async () => {
  const dir = scratch();
  try {
    const report = await runMissionAcceptance({ dir });
    assert.equal(report.schema, MISSION_ACCEPTANCE_SCHEMA);
    assert.equal(report.passed, true);
    assert.deepEqual(report.stages.map(stage => stage.id), [
      'intake-and-review',
      'supervised-durable-execution',
      'model-boundary-registry',
      'governed-planner-and-verifier',
      'one-mission-one-identity-one-ledger',
      'audit-chain-recomputes',
      'observability-measures-and-closes'
    ]);
    for (const stage of report.stages) assert.equal(stage.state, 'passed', JSON.stringify(stage));
    // The mission was reviewed, run under supervision, and its objective was
    // adjudicated against the reviewed criteria.
    assert.equal(report.evidence.objectiveId !== null, true);
    assert.equal(report.stages[1].detail.tasks.join(','), 'ledger-a,ledger-b');
    assert.equal(report.stages[3].detail.verification, 'verified');
    assert.equal(report.stages[5].detail.events.includes('mission.finished'), true);
    assert.equal(report.stages[6].detail.budgets['mission.success-rate'], 'within-objective');
    // The mission is one identity, one id and one ledger: the gateway's money
    // and the mission's books agree to the micro-dollar, and another
    // mission's call did not land in them.
    const joined = report.stages[4].detail;
    assert.equal(joined.missionId, report.evidence.missionId);
    assert.equal(joined.ledgerSettledMicro, joined.gatewaySpentMicro);
    assert.equal(joined.differenceMicro, 0);
    assert.ok(joined.gatewaySpentMicro > 0);
    assert.equal(joined.otherMissionSpentMicro, 250);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the planner is behind the gateway and the hostile observation never reaches the model', async () => {
  const dir = scratch();
  try {
    const report = await runMissionAcceptance({ dir });
    assert.equal(report.passed, true);
    // The planner is a routed, costed, recorded model call.
    assert.ok(report.evidence.gatewayCalls >= 2);
    // The fixture transport declares a real price, so the mission's money is
    // accounted rather than being a column of zeroes.
    assert.equal(report.evidence.spentMicro, 500);
    // The hostile observation was withheld and the ordinary one was admitted:
    // withholding is not deafness.
    assert.equal(report.evidence.modelSawHostile, false);
    assert.equal(report.evidence.modelSawOrdinary, true);
    assert.equal(report.evidence.quarantined, 0);
    assert.equal(report.evidence.admitted, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the acceptance never claims a hosted model or a hosted system was verified', async () => {
  const dir = scratch();
  try {
    const report = await runMissionAcceptance({ dir });
    assert.equal(report.evidence.hostedVerified, false);
    assert.equal(report.evidence.externalActions, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a killed mission keeps its checkpoints and the rest runs exactly once', async () => {
  const dir = scratch();
  try {
    const report = await runMissionRecoveryDrill({ dir });
    assert.equal(report.schema, RECOVERY_DRILL_SCHEMA);
    assert.equal(report.passed, true);
    assert.deepEqual(report.checks.map(check => check.id), [
      'live-lease-is-not-an-expired-claim',
      'checkpoints-survive-the-kill',
      'reviewed-resume-runs-the-rest-exactly-once',
      'audit-chain-recomputes-after-the-kill',
      'incident-closes-against-a-healthy-measurement'
    ]);
    for (const check of report.checks) assert.equal(check.state, 'passed', JSON.stringify(check));
    // The dead owner is not an expired claim while the lease is live.
    assert.equal(report.checks[0].detail.state, 'running');
    // The checkpoint written before the kill survives it.
    assert.deepEqual(report.checks[1].detail.checkpoints, ['a']);
    // The task that was already verified keeps the thread that verified it,
    // so the remaining work ran exactly once.
    const resume = report.checks[2].detail;
    assert.deepEqual(resume.tasks, ['a', 'b', 'c']);
    assert.deepEqual(resume.checkpoints, ['a', 'b', 'c']);
    assert.equal(resume.repeatedThreadId, resume.firstThreadId);
    // The incident is closed against a healthy measurement, not a say-so.
    assert.deepEqual(report.checks[4].detail.timeline, ['declared', 'acknowledged', 'noted', 'mitigated', 'resolved']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the operator entry point reports both legs together', async () => {
  const dir = scratch();
  try {
    const report = await acceptMissionEndToEnd({ dir });
    assert.equal(report.state, 'passed');
    assert.equal(report.acceptance.passed, true);
    assert.equal(report.drill.passed, true);
    assert.equal(report.hostedVerified, false);
    assert.equal(report.externalActions, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the acceptance refuses a bad directory or scope rather than guessing', async () => {
  await assert.rejects(() => runMissionAcceptance({ dir: '' }), /INVALID_ACCEPTANCE_DIR/);
  await assert.rejects(() => runMissionAcceptance({ dir: scratch(), scope: { actor: 'operator' } }), /INVALID_ACCEPTANCE_SCOPE/);
  await assert.rejects(() => runMissionRecoveryDrill({ dir: '' }), /INVALID_DRILL_DIR/);
});

test('the mission under acceptance is fixed and reviewed, not model output', () => {
  assert.equal(ACCEPTANCE_MISSION.objective, 'Total the reviewed ledger and prove the total');
  assert.equal(ACCEPTANCE_MISSION.tasks.length, 2);
  assert.deepEqual(ACCEPTANCE_MISSION.tasks[1].dependsOn, ['ledger-a']);
  assert.deepEqual(ACCEPTANCE_MISSION.criteria.map(criterion => criterion.statement), ['tool:math.sum.sum == 40']);
  assert.equal(Object.isFrozen(ACCEPTANCE_MISSION), true);
});
