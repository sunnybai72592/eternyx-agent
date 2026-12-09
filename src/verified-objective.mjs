import { createAgentLoop } from './agent-loop.mjs';
import { toolInputValid, verifyLocalReceipt } from './core.mjs';

const formats = new Map([
  ['sum', { tool: 'math.sum', field: 'values' }],
  ['summarize', { tool: 'math.summary', field: 'values' }],
  ['total columns', { tool: 'data.columnTotals', field: 'rows' }]
]);

// Compile the operator's entire request before inference. No model-supplied
// criterion or trailing free-form instruction can broaden the objective.
function compileObjective(objective) {
  if (typeof objective !== 'string' || objective.length > 2000) throw Error('INVALID_OBJECTIVE');
  const match = /^(sum|summarize|total columns)\s+(\[[\s\S]*\])$/i.exec(objective.trim());
  if (!match) throw Error('UNSUPPORTED_VERIFIED_OBJECTIVE');
  const { tool, field } = formats.get(match[1].toLowerCase());
  let values;
  try {
    values = JSON.parse(match[2]);
  } catch {
    throw Error('INVALID_OBJECTIVE_INPUT');
  }
  const input = { [field]: values };
  if (!toolInputValid(tool, input)) throw Error('INVALID_OBJECTIVE_INPUT');
  return { tool, input };
}

export async function runVerifiedObjective(objective, options) {
  const task = compileObjective(objective);
  const loop = createAgentLoop({
    ...options,
    allowedTools: [task.tool],
    maxCalls: 1,
    system: 'Use the offered tool once on the exact requested data. Finish by returning its complete compact JSON output, with no other text.'
  });
  const run = await loop.run(objective);
  if (!run.conversationComplete) return run;
  const [receipt] = run.receipts;
  let reason;
  if (run.refusals.length || !receipt || !verifyLocalReceipt({ ...task, id: receipt.taskId }, receipt)) {
    reason = 'OBJECTIVE_EVIDENCE_MISMATCH';
  } else if (run.final.trim() !== JSON.stringify(receipt.output)) {
    reason = 'OBJECTIVE_ANSWER_MISMATCH';
  }
  if (reason) return Object.freeze({ ...run, status: 'incomplete', reason });
  return Object.freeze({ ...run, objectiveVerified: true, evidence: 'verified-objective-and-final-answer' });
}
