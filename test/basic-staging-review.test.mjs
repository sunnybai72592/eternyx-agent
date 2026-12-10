import { reviewBasicGenerationActivity } from "../src/basic-generation-review.mjs";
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

test('activity review checks six distinct authenticated metadata lookups', async () => {
  const reports = stagingCaseIds.map(id => ({ ...report(id), generationIds: ['gen-' + id + '-1', 'gen-' + id + '-2'] }));
  let calls = 0;
  async function fetcher(url, options) {
    calls++;
    const id = new URL(url).searchParams.get('id');
    assert.equal(url, 'https://openrouter.ai/api/v1/generation?id=' + id);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    return Response.json({ data: { id, model: PROFILE.model, provider_name: PROFILE.providerLabel,
      cancelled: false, total_cost: 0, finish_reason: id.endsWith('-1') ? 'tool_calls' : 'stop' } });
  }
  const review = await reviewBasicGenerationActivity(reports, { key: 'fixture', fetcher });
  assert.equal(review.metadataMatched, true);
  assert.equal(review.checks.length, 6);
  assert.equal(calls, 6);
  for (const patch of [{ total_cost: null }, { total_cost: 1 }, { cancelled: true }, { model: 'different' },
    { id: 'gen-other' }, { provider_name: 'Other' }, { finish_reason: 'stop' }]) {
    const failed = await reviewBasicGenerationActivity(reports, { key: 'fixture', async fetcher(url, options) {
      const { data } = await (await fetcher(url, options)).json();
      return Response.json({ data: { ...data, ...patch } });
    } });
    assert.equal(failed.reason, 'METADATA_MISMATCH');
    assert.equal(failed.checks.length, 1);
  }
  for (const ids of [undefined, ['gen-a','gen-a'], ['gen-a','gen-sum-1'], [null,'gen-b']]) {
    const changed = structuredClone(reports);
    changed[2].generationIds = ids;
    const before = calls;
    assert.equal((await reviewBasicGenerationActivity(changed, { key: 'fixture', fetcher })).metadataMatched, false);
    assert.equal(calls, before);
  }
  const unavailable = await reviewBasicGenerationActivity(reports, { key: 'fixture', fetcher: async () => new Response(null, { status: 429 }) });
  assert.equal(unavailable.reason, 'METADATA_UNAVAILABLE');
});
