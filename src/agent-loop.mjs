import { createHash } from 'node:crypto';
import { toolCatalog, runVerifiedTool } from './core.mjs';
import { buildRequest, toolDefinitions, toolResultMessage, validateTurn } from './model-protocol.mjs';

// The agent loop.
//
// This is the first module in the repository where a model drives execution.
// The loop is deliberately small and deliberately strict:
//
//   propose -> validate -> authorize -> execute -> verify -> observe -> repeat
//
// Every arrow is a real gate. The model proposes a tool call. The registry
// validates the arguments. The sentinel authorizes that exact call. The
// registry runs it and re-verifies the output. Only then is the result shown
// back to the model.
//
// What the loop deliberately does NOT do:
//  - It does not let the model define a tool. Tools come from the private
//    registry; the model only ever sees a description of them.
//  - It does not let the model skip a step. There is no path from a model
//    response to an execution that does not pass through the authorizer.
//  - It does not let the model widen scope. A denied proposal is reported
//    back as a refusal and the model continues; it never escalates.
//  - It does not retry a failed call on the model's behalf. A failed call is
//    a recorded failure.
//
// The loop terminates on a final answer, on the step ceiling, or on a
// transport error. Every turn is recorded so the run can be reconstructed
// after the fact.
const deny = code => { throw new Error(code); };
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const bounded = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed();

const DEFAULT_SYSTEM = [
  'You are a tool-using assistant operating inside a governed local runtime.',
  'You may request tools that are offered to you. You cannot create, modify or',
  'authorize tools. Call a tool when it is needed, and otherwise answer directly.',
  'When a tool is refused, do not attempt to achieve the same effect another way;',
  'explain what you needed and why it was not permitted.',
  'Be concise. Do not claim an action was performed unless a tool result says so.'
].join(' ');

export function createAgentLoop({ transport, authorizer, maxSteps = 8, maxTokens = 1024, system = DEFAULT_SYSTEM } = {}) {
  if (!transport || typeof transport.complete !== 'function') deny('INVALID_TRANSPORT');
  if (!authorizer || typeof authorizer.authorize !== 'function') deny('INVALID_AUTHORIZER');
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32) deny('INVALID_MAX_STEPS');
  if (!Number.isInteger(maxTokens) || maxTokens < 16 || maxTokens > 8192) deny('INVALID_MAX_TOKENS');
  if (!bounded(system, 10000)) deny('INVALID_SYSTEM_PROMPT');

  const tools = toolDefinitions(toolCatalog());

  async function run(objective) {
    if (!bounded(objective, 2000) || !objective.trim()) deny('INVALID_OBJECTIVE');
    const messages = [{ role: 'user', content: objective }];
    const turns = [];
    const receipts = [];
    const refusals = [];
    let final = null;

    for (let step = 0; step < maxSteps; step++) {
      let turn;
      try {
        const request = buildRequest({ system, messages, tools, maxTokens });
        turn = await transport.complete(request);
      } catch (e) {
        return Object.freeze({
          status: 'failed',
          reason: e instanceof Error ? e.message : 'TRANSPORT_FAILED',
          objective, turns, receipts, refusals, final: null
        });
      }
      validateTurn(turn);

      const record = {
        step: step + 1,
        text: turn.text,
        proposed: turn.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
        calls: []
      };

      // A turn with no proposed calls is the model's final answer.
      if (turn.toolCalls.length === 0) {
        record.kind = 'final';
        turns.push(Object.freeze(record));
        final = turn.text ?? '';
        return Object.freeze({
          status: 'completed',
          objective, turns, receipts, refusals, final,
          stepCount: turns.length
        });
      }

      record.kind = 'tool';
      // The model's own text accompanies its calls and is preserved, so the
      // record shows the reasoning that produced the calls.
      if (turn.text) messages.push({ role: 'assistant', content: turn.text });

      for (const call of turn.toolCalls) {
        const decision = authorizer.authorize(call);
        if (decision.decision !== 'approved') {
          const refusal = { callId: call.id, tool: call.name, reason: decision.reason };
          refusals.push(Object.freeze(refusal));
          record.calls.push(Object.freeze({ ...refusal, outcome: 'refused' }));
          // The model is told the call was refused. It may continue with
          // another call; it may not retry the same one into a bypass.
          messages.push(toolResultMessage(call, JSON.stringify({ error: 'REFUSED', reason: decision.reason })));
          continue;
        }
        let receipt;
        try {
          receipt = runVerifiedTool(call.name, call.arguments, call.id);
        } catch (e) {
          const reason = e instanceof Error ? e.message : 'TOOL_FAILED';
          refusals.push(Object.freeze({ callId: call.id, tool: call.name, reason }));
          record.calls.push(Object.freeze({ callId: call.id, tool: call.name, outcome: 'failed', reason }));
          messages.push(toolResultMessage(call, JSON.stringify({ error: 'FAILED', reason })));
          continue;
        }
        receipts.push(receipt);
        record.calls.push(Object.freeze({
          callId: call.id, tool: call.name, outcome: 'executed',
          outputHash: receipt.outputHash, status: receipt.status
        }));
        messages.push(toolResultMessage(call, receipt.output));
      }

      turns.push(Object.freeze(record));
    }

    // The step ceiling was reached without a final answer. The work done so
    // far is still reported; the run is not silently successful.
    return Object.freeze({
      status: 'incomplete',
      reason: 'STEP_LIMIT_REACHED',
      objective, turns, receipts, refusals, final: null,
      stepCount: turns.length
    });
  }

  return Object.freeze({ run, tools, maxSteps });
}

// A stable digest of a completed run, so an operator can tell two runs apart
// and a receipt can be bound to the run that produced it.
export function runDigest(result) {
  if (!result || typeof result !== 'object') deny('INVALID_RUN');
  return digest({
    objective: result.objective,
    status: result.status,
    turns: result.turns,
    receipts: result.receipts
  });
}
