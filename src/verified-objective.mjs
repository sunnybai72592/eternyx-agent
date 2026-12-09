import { createAgentLoop } from './agent-loop.mjs';
import { toolInputValid, verifyLocalReceipt } from './core.mjs';
import { isDeepStrictEqual } from 'node:util';

const formats = new Map([
  ['sum', { tool: 'math.sum', field: 'values' }],
  ['summarize', { tool: 'math.summary', field: 'values' }],
  ['total columns', { tool: 'data.columnTotals', field: 'rows' }]
]);
const chained = new Map([
  ['sum column totals','math.sum'],
  ['summarize column totals','math.summary']
]);

function parseObjectiveInput(source) {
  try { return JSON.parse(source); } catch { throw Error('INVALID_OBJECTIVE_INPUT'); }
}

// Compile the entire operator objective before inference. Model-proposed
// criteria and trailing instructions cannot broaden the reviewed operation.
function compileObjective(objective) {
  if (typeof objective !== 'string' || objective.length > 2000) throw Error('INVALID_OBJECTIVE');
  const textRequest = /^(measure text|count occurrences)\s+([\s\S]+)$/i.exec(objective.trim());
  if (textRequest) {
    const measure = textRequest[1].toLowerCase() === 'measure text';
    const value = parseObjectiveInput(textRequest[2]);
    if (measure && (typeof value !== 'string' || !value.isWellFormed())) throw Error('INVALID_OBJECTIVE_INPUT');
    if (!measure && (!Array.isArray(value) || value.length !== 2)) throw Error('INVALID_OBJECTIVE_INPUT');
    const tool = measure ? 'text.stats' : 'text.find';
    const input = measure ? { text: value } : { text: value[1], query: value[0] };
    if (!toolInputValid(tool, input)) throw Error('INVALID_OBJECTIVE_INPUT');
    return { tool, input, next: null };
  }
  const match = /^(sum column totals|summarize column totals|sum|summarize|total columns)\s+(\[[\s\S]*\])$/i.exec(objective.trim());
  if (!match) throw Error('UNSUPPORTED_VERIFIED_OBJECTIVE');
  const kind=match[1].toLowerCase(), next=chained.get(kind)??null;
  const { tool, field } = next ? formats.get('total columns') : formats.get(kind);
  const values = parseObjectiveInput(match[2]);
  const input = { [field]: values };
  if (!toolInputValid(tool, input)) throw Error('INVALID_OBJECTIVE_INPUT');
  return { tool, input, next };
}
function matches(task, receipt) {
  if (!receipt) return false;
  const check = input => verifyLocalReceipt({ tool: task.tool, input, id: receipt.taskId }, receipt);
  if (check(task.input)) return true;
  // text.find accepts either JSON member order; receipts hash the original serialization.
  return task.tool === 'text.find' && check({ query: task.input.query, text: task.input.text });
}
function expectedTask(task,prior){
  if(prior.length===0)return {tool:task.tool,input:task.input};
  if(task.next&&prior.length===1&&matches(task,prior[0])){
    const input={values:prior[0].output.totals};
    if(toolInputValid(task.next,input))return {tool:task.next,input};
  }
  return null;
}

export async function runVerifiedObjective(objective, options) {
  const task = compileObjective(objective);
  const loop = createAgentLoop({
    ...options,
    allowedTools: task.next?[task.tool,task.next]:[task.tool],
    maxCalls: task.next?2:1,
    // Reject wrong inputs before a grant, a ledger claim or execution. A
    // derived call is only legal after observing a separately verified turn.
    callGuard(call,{priorReceipts,turnCallCount}){
      if(turnCallCount!==1)return false;
      const expected=expectedTask(task,priorReceipts);
      return !!expected&&call.name===expected.tool&&isDeepStrictEqual(call.arguments,expected.input);
    },
    system: task.next
      ? 'First use data.columnTotals on the exact requested table. After receiving its verified tool result, use '+task.next+' on the exact totals array. Request only one tool in each turn. Finish with compact JSON {"columns":<complete first output>,"aggregate":<complete second output>} and no other text.'
      : 'Use the offered tool once on the exact requested data. Finish by returning its complete compact JSON output, with no other text.'
  });
  const run = await loop.run(objective);
  if (!run.conversationComplete) return run;
  const [first,second] = run.receipts;
  const derived=task.next?expectedTask(task,[first]):null;
  let reason;
  if (run.refusals.length || run.receipts.length!==(task.next?2:1) || !matches(task,first) || (task.next&&(!derived||!matches(derived,second)))) {
    reason = 'OBJECTIVE_EVIDENCE_MISMATCH';
  } else {
    const output=task.next?{columns:first.output,aggregate:second.output}:first.output;
    if(run.final.trim()!==JSON.stringify(output))reason='OBJECTIVE_ANSWER_MISMATCH';
  }
  if (reason) return Object.freeze({ ...run, status: 'incomplete', reason });
  return Object.freeze({ ...run, objectiveVerified: true, evidence: 'verified-objective-and-final-answer' });
}
