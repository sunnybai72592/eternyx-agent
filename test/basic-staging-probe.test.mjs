import test from 'node:test';
import assert from 'node:assert/strict';
import { runBasicStagingProbe } from '../src/basic-staging-probe.mjs';
import { reviewBasicStagingReports } from '../src/basic-staging-review.mjs';
import { PROFILE, ENDPOINT } from '../src/openrouter-mock-transport.mjs';

async function fixture({ cost = 0, wrongInput = false, wrongAnswer = false, unavailable = false, wrongProvider = false, caseId, wireName = 'math_sum', input = { values: [17,-4,9] }, answer = '{"sum":22}', wrongTool = false } = {}) {
  const requests = [];
  const report = await runBasicStagingProbe({ key: 'test-secret', caseId, async fetcher(url, options) {
    assert.equal(options.redirect, 'error');
    if (!requests.length && options.method !== 'POST') {
      assert.equal(options.headers, undefined);
      assert.equal(url, 'https://openrouter.ai/api/v1/models/' + PROFILE.model + '/endpoints');
      return Response.json({ data: { id: PROFILE.model, endpoints: [{ tag: PROFILE.providerSlug,
        provider_name: PROFILE.providerLabel, status: 0, pricing: { prompt: '0', completion: '0' },
        supported_parameters: ['tools','tool_choice'] }] } });
    }
    assert.equal(url, ENDPOINT);
    assert.equal(options.headers.Authorization, 'Bearer test-secret');
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(body.model, PROFILE.model);
    assert.equal(body.provider.allow_fallbacks, false);
    assert.deepEqual(body.provider.only, [PROFILE.providerSlug]);
    assert.equal(body.tools[0].function.parameters.type, 'object');
    assert.deepEqual(body.tools.map(t => t.function.name), [wireName]);
    if (unavailable) return new Response(null, { status: 429 });
    const first = requests.length === 1;
    const message = first ? { role: 'assistant', tool_calls: [{ id: 'sum1', type: 'function',
      function: { name: wrongTool ? 'math_sum' : wireName, arguments: JSON.stringify(wrongInput ? { values: [22] } : input) } }] }
      : { role: 'assistant', content: wrongAnswer ? '{"sum":23}' : answer };
    if (!first) assert.deepEqual(body.messages.at(-1), { role: 'tool', tool_call_id: 'sum1', content: answer });
    return Response.json({ id: 'gen-fixture-' + requests.length, provider: wrongProvider ? 'other' : PROFILE.providerLabel, model: PROFILE.model, usage: { cost },
      choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }] });
  } });
  assert.ok(!JSON.stringify(report).includes('test-secret'));
  return report;
}

test('two zero-cost turns with an independently verified local receipt', async () => {
  const report = await fixture();
  assert.equal(report.verified, true);
  assert.deepEqual(report.generationIds, ['gen-fixture-1','gen-fixture-2']);
  const review = reviewBasicStagingReports([JSON.parse(JSON.stringify(report))]);
  assert.equal(review.cases.find(c => c.caseId === report.caseId).status, 'CONSISTENT');
  assert.deepEqual(report.reportedCostPerAttempt, [0,0]);
  assert.equal(report.receipts.length, 1);
});
for (const [name, config, costs] of [
  ['wrong input', { wrongInput: true }, [0]], ['wrong provider', { wrongProvider: true }, [0]],
  ['wrong answer', { wrongAnswer: true }, [0,0]], ['unknown cost', { cost: null }, [null]],
  ['positive cost', { cost: 0.1 }, [0.1]], ['rate limited', { unavailable: true }, [null]]
]) test(name, async () => {
  const report = await fixture(config);
  assert.equal(report.verified, false);
  assert.deepEqual(report.reportedCostPerAttempt, costs);
  assert.equal(report.receipts.length, config.wrongAnswer ? 1 : 0);
});

for (const config of [
  { caseId: 'summary', wireName: 'math_summary', input: { values: [8,-3,8,0] },
    answer: '{"count":4,"sum":13,"min":-3,"max":8}' },
  { caseId: 'columns', wireName: 'data_columnTotals', input: { rows: [[7,-4],[0,9],[-2,1]] },
    answer: '{"rowCount":3,"totals":[5,6]}' }
]) test(config.caseId + ' binds proposal, receipt, answer and cost to one case', async () => {
  const report = await fixture(config);
  assert.equal(report.caseId, config.caseId);
  assert.equal(report.verified, true);
  assert.deepEqual(report.generationIds, ['gen-fixture-1','gen-fixture-2']);
  const review = reviewBasicStagingReports([JSON.parse(JSON.stringify(report))]);
  assert.equal(review.cases.find(c => c.caseId === report.caseId).status, 'CONSISTENT');
  assert.deepEqual(report.receipts[0].output, JSON.parse(config.answer));
  assert.deepEqual(report.reportedCostPerAttempt, [0,0]);
  for (const flag of ['wrongTool', 'wrongInput', 'wrongAnswer']) {
    const failed = await fixture({ ...config, [flag]: true });
    assert.equal(failed.verified, false);
    assert.equal(failed.receipts.length, flag === 'wrongAnswer' ? 1 : 0);
    assert.deepEqual(failed.reportedCostPerAttempt, flag === 'wrongAnswer' ? [0,0] : [0]);
  }
});

test('unknown cases rejected before catalog access', async () => {
  let calls = 0;
  await assert.rejects(runBasicStagingProbe({ caseId: 'all', key: 'test-secret',
    fetcher() { calls++; } }), /UNKNOWN_STAGING_CASE/);
  assert.equal(calls, 0);
});
