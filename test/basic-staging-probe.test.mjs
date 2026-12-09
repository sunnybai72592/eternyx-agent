import test from 'node:test';
import assert from 'node:assert/strict';
import { runBasicStagingProbe } from '../src/basic-staging-probe.mjs';
import { PROFILE, ENDPOINT } from '../src/openrouter-mock-transport.mjs';

async function fixture({ cost = 0, wrongInput = false, wrongAnswer = false, unavailable = false, wrongProvider = false } = {}) {
  const requests = [];
  const report = await runBasicStagingProbe({ key: 'test-secret', async fetcher(url, options) {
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
    if (unavailable) return new Response(null, { status: 429 });
    const first = requests.length === 1;
    const message = first ? { role: 'assistant', tool_calls: [{ id: 'sum1', type: 'function',
      function: { name: 'math_sum', arguments: JSON.stringify({ values: wrongInput ? [22] : [17,-4,9] }) } }] }
      : { role: 'assistant', content: wrongAnswer ? '{"sum":23}' : '{"sum":22}' };
    if (!first) assert.deepEqual(body.messages.at(-1), { role: 'tool', tool_call_id: 'sum1', content: '{"sum":22}' });
    return Response.json({ provider: wrongProvider ? 'other' : PROFILE.providerLabel, model: PROFILE.model, usage: { cost },
      choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }] });
  } });
  assert.ok(!JSON.stringify(report).includes('test-secret'));
  return report;
}

test('two zero-cost turns with an independently verified local receipt', async () => {
  const report = await fixture();
  assert.equal(report.verified, true);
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
