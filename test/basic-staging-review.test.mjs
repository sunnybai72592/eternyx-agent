import test from 'node:test';
import assert from 'node:assert/strict';
import { getStagingCase, stagingCaseIds } from '../src/basic-staging-cases.mjs';
import { runVerifiedTool } from '../src/core.mjs';
import { reviewBasicStagingReports } from '../src/basic-staging-review.mjs';
import { PROFILE } from '../src/openrouter-mock-transport.mjs';

function report(caseId) {
  const task = getStagingCase(caseId);
  return { caseId, model: PROFILE.model, provider: PROFILE.providerSlug, objective: task.objective,
    verified: true, reason: null, reportedCostPerAttempt: [0,0], verifiedAnswer: JSON.stringify(task.expected),
    receipts: [runVerifiedTool(task.toolName, task.input, 'fixture')] };
}

test('complete set verifies in any order without attesting provider origin', () => {
  const review = reviewBasicStagingReports(stagingCaseIds.map(report).reverse());
  assert.equal(review.consistent, true);
  assert.equal(review.providerOriginVerified, false);
});
test('missing, duplicate and unknown cases', () => {
  const review = reviewBasicStagingReports([report('sum'), report('sum')]);
  assert.deepEqual(review.cases.map(c => c.status), ['DUPLICATE_REPORT','MISSING_REPORT','MISSING_REPORT']);
  assert.throws(() => reviewBasicStagingReports([{ caseId: 'other' }]), /INVALID_REPORT_SET/);
});
for (const [reason, change] of [
  ['RECEIPT_MISMATCH', r => { r.receipts = report('summary').receipts; }],
  ['ANSWER_UNCONFIRMED', r => { delete r.verifiedAnswer; }],
  ['ANSWER_UNCONFIRMED', r => { r.verifiedAnswer = '{"sum":23}'; }],
  ['COST_UNCONFIRMED', r => { r.reportedCostPerAttempt = [null,0]; }],
  ['IDENTITY_MISMATCH', r => { r.provider = 'other'; }],
  ['PROBE_UNVERIFIED', r => { r.verified = false; }]
]) test(reason + ' rejects inconsistent evidence', () => {
  const reports = stagingCaseIds.map(report);
  change(reports[0]);
  const review = reviewBasicStagingReports(reports);
  assert.equal(review.consistent, false);
  assert.equal(review.cases[0].status, reason);
});
