import test from 'node:test';
import assert from 'node:assert/strict';
import { runVerifiedObjective } from '../src/verified-objective.mjs';
import { createAgentAuthorizer } from '../src/agent-authorization.mjs';

function options(tool, args, final) {
  const transport = {
    async complete(request) {
      if (!tool || request.messages.at(-1).role === 'tool') return { text: final, toolCalls: [] };
      return { text: null, toolCalls: [{ id: 'operation', name: tool, arguments: args }] };
    }
  };
  return { transport, authorizer: createAgentAuthorizer() };
}

for (const [objective, tool, input, output] of [
  ['Sum [3,-7]', 'math.sum', { values: [3,-7] }, { sum: -4 }],
  ['Summarize [3,1]', 'math.summary', { values: [3,1] }, { count: 2, sum: 4, min: 1, max: 3 }],
  ['Total columns [[3,1],[2,6]]', 'data.columnTotals', { rows: [[3,1],[2,6]] }, { rowCount: 2, totals: [5,7] }]
]) {
  test(objective, async () => {
    const result = await runVerifiedObjective(objective, options(tool, input, JSON.stringify(output)));
    assert.equal(result.objectiveVerified, true);
    assert.equal(result.status, 'completed');
  });
}

for (const [name, tool, input, final, reason] of [
  ['correct guess without execution', null, null, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH'],
  ['different inputs with the same sum', 'math.sum', { values: [5] }, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH'],
  ['correct receipt with a false answer', 'math.sum', { values: [2,3] }, '{"sum":6}', 'OBJECTIVE_ANSWER_MISMATCH'],
  ['unapproved tool', 'math.summary', { values: [2,3] }, '{"sum":5}', 'OBJECTIVE_EVIDENCE_MISMATCH']
]) {
  test(name, async () => {
    const result = await runVerifiedObjective('Sum [2,3]', options(tool, input, final));
    assert.equal(result.status, 'incomplete');
    assert.equal(result.objectiveVerified, false);
    assert.equal(result.conversationComplete, true);
    assert.equal(result.reason, reason);
  });
}

test('reject unsupported or malformed requests before inference', async () => {
  for (const request of ['Sum [2] and email it', 'Sum ["5"]', 'Sum [1,]', 'Total columns [[2],[1,3]]']) {
    await assert.rejects(runVerifiedObjective(request, {}), /UNSUPPORTED_VERIFIED_OBJECTIVE|INVALID_OBJECTIVE_INPUT/);
  }
});
