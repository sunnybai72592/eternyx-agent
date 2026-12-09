import { checkBasicProvider } from './basic-provider-preflight.mjs';
import { PROFILE, ENDPOINT, buildMockRequest } from './openrouter-mock-transport.mjs';
import { parseToolCall } from './model-protocol.mjs';
import { createAgentAuthorizer } from './agent-authorization.mjs';
import { runVerifiedObjective } from './verified-objective.mjs';

// Each case binds one registered tool to fixed synthetic inputs and a known answer.
const cases = new Map([
  ['sum', { objective: 'Sum [17,-4,9]', toolName: 'math.sum',
    input: { values: [17,-4,9] }, expected: { sum: 22 } }],
  ['summary', { objective: 'Summarize [8,-3,8,0]', toolName: 'math.summary',
    input: { values: [8,-3,8,0] }, expected: { count: 4, sum: 13, min: -3, max: 8 } }],
  ['columns', { objective: 'Total columns [[7,-4],[0,9],[-2,1]]', toolName: 'data.columnTotals',
    input: { rows: [[7,-4],[0,9],[-2,1]] }, expected: { rowCount: 3, totals: [5,6] } }]
]);
const catalogUrl = 'https://openrouter.ai/api/v1/models/' + PROFILE.model + '/endpoints';

async function readJson(fetcher, url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: controller.signal });
    if (!response.ok) throw Error('HTTP_' + response.status);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1048576) throw Error('RESPONSE_TOO_LARGE');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function runBasicStagingProbe({ key, fetcher = fetch, caseId = 'sum' }) {
  if (!cases.has(caseId)) throw Error('UNKNOWN_STAGING_CASE');
  const { objective, toolName, input, expected } = cases.get(caseId);
  const wireName = toolName.replace('.', '_');
  const args = JSON.stringify(input);
  if (typeof key !== 'string' || !key.trim()) throw Error('STAGING_KEY_REQUIRED');
  const listing = checkBasicProvider(await readJson(fetcher, catalogUrl));
  if (!listing.eligibleForProbe) throw Error(listing.reason);
  const policy = buildMockRequest({ mode: 'mock-only', requestId: 'staging', modelAlias: PROFILE.alias,
    fixtureId: 'synthetic-greeting-v1' }).request.body.provider;
  const costs = [];
  let acceptedCall;
  const transport = {
    async complete(request) {
      const messages = [{ role: 'system', content: request.system }, { role: 'user', content: objective }];
      if (acceptedCall) {
        const observation = request.messages.at(-1);
        if (observation.role !== 'tool' || observation.toolCallId !== acceptedCall.id ||
            observation.content !== JSON.stringify(expected)) throw Error('LOCAL_OBSERVATION_MISMATCH');
        messages.push({ role: 'assistant', content: null, tool_calls: [acceptedCall] },
          { role: 'tool', tool_call_id: acceptedCall.id, content: observation.content });
      }
      const tool = request.tools[0];
      const body = { model: PROFILE.model, provider: policy, stream: false, max_completion_tokens: 128,
        messages, tools: [{ type: 'function', function: { name: wireName, description: tool.description,
          parameters: tool.parameters } }], tool_choice: 'auto' };
      costs.push(null);
      let response;
      try {
        response = await readJson(fetcher, ENDPOINT, { method: 'POST', headers: {
          Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } catch (error) {
        throw Error(/^HTTP_\d{3}$/.test(error.message) ? error.message : 'PROVIDER_RESPONSE_UNAVAILABLE');
      }
      const cost = response?.usage?.cost;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) costs[costs.length - 1] = cost;
      if (cost !== 0) throw Error('ZERO_COST_UNCONFIRMED');
      const choice = response.choices?.[0];
      if (response.error || response.model !== PROFILE.model || response.provider !== PROFILE.providerLabel ||
          response.choices?.length !== 1 || choice?.error || choice?.message?.role !== 'assistant' ||
          choice.message.refusal) throw Error('UNEXPECTED_PROVIDER_RESPONSE');
      const calls = choice.message.tool_calls;
      if (acceptedCall) {
        if (choice.finish_reason !== 'stop' || (calls !== undefined && (!Array.isArray(calls) || calls.length))) throw Error('EXPECTED_FINAL_ANSWER');
        return { text: choice.message.content, toolCalls: [] };
      }
      if (choice.finish_reason !== 'tool_calls' || !Array.isArray(calls) || calls.length !== 1 ||
          calls[0]?.type !== 'function' || calls[0].function?.name !== wireName) throw Error(caseId === 'sum' ? 'EXPECTED_SUM_CALL' : 'EXPECTED_CASE_CALL');
      const call = parseToolCall({ id: calls[0].id, name: toolName, arguments: calls[0].function.arguments });
      if (JSON.stringify(call.arguments) !== args) throw Error(caseId === 'sum' ? 'UNEXPECTED_SUM_INPUT' : 'UNEXPECTED_CASE_INPUT');
      acceptedCall = { id: call.id, type: 'function', function: { name: wireName, arguments: args } };
      return { text: null, toolCalls: [call] };
    }
  };
  const run = await runVerifiedObjective(objective, { transport, authorizer: createAgentAuthorizer(), maxSteps: 2 });
  return { caseId, model: PROFILE.model, provider: PROFILE.providerSlug, objective, verified: run.objectiveVerified,
    reason: run.reason ?? null, receipts: run.receipts, reportedCostPerAttempt: costs };
}
