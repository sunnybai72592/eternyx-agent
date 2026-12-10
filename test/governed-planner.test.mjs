import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInferenceGateway } from '../src/inference-gateway.mjs';
import { openObjectiveRuntime } from '../src/objective-runtime.mjs';
import { createGovernedPlanner, createJsonTransportAdapter } from '../src/governed-planner.mjs';
import { runObjective } from '../src/long-horizon-runner.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';

const scope = { actor: 'operator', tenant: 'local' };
const bounds = { maxSteps: 3, maxStepMs: 1000, maxTotalMs: 60000, maxToolCalls: 10 };
const digest = 'a'.repeat(64);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-planner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A transport that answers with a fixed JSON plan, standing in for a model.
function gateway(t, { answer = { action: 'step', objective: 'sum the invoice total' }, cost = 0, locality = 'local' } = {}) {
  const dir = fixture(t);
  const g = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope });
  t.after(() => g.close());
  const adapter = { complete: async () => ({ text: JSON.stringify(answer), toolCalls: [], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } }) };
  g.registerTransport({ id: 'planner-1', provider: 'fixture', model: 'planner-fixture', digest, locality, costMicroUsd: cost, adapter });
  g.route('planning', 'planner-1');
  return g;
}

test('the planner asks the model through the governed gateway and records the call', async t => {
  const g = gateway(t);
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  const plan = await planner.plan({ state: { run: { objective: 'total the invoice', criteria: [] }, receipts: [] }, stepCount: 0 });
  assert.equal(plan.kind, 'act');
  assert.equal(plan.objective, 'sum the invoice total');
  assert.equal(plan.plan.transportId, 'planner-1');
  // The call is on the record with its cost, and the chain still verifies.
  const status = g.status();
  assert.equal(status.calls, 1);
  assert.equal(status.spentMicro, 0);
  assert.equal(g.verify().valid, true);
  assert.equal(planner.calls(), 1);
});

test('a tool the operator did not allow stops the run instead of being attempted', async t => {
  const g = gateway(t, { answer: { action: 'step', objective: 'do it', tool: 'shell.exec', arguments: { cmd: 'rm' } } });
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  await assert.rejects(() => planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 }), /PLANNER_TOOL_NOT_ALLOWED/);
});

test('a response that is not a plan is refused rather than guessed at', async t => {
  const g = gateway(t, { answer: { action: 'step', objective: 'x', tool: 'math.sum' } });
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  await assert.rejects(() => planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 }), /INVALID_PLANNER_RESPONSE/);
});

test('the planner cannot claim the objective is complete', async t => {
  const g = gateway(t, { answer: { action: 'step', objective: 'I am done, the objective is verified' } });
  const planner = createGovernedPlanner({ gateway: g });
  const plan = await planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 });
  // The planner proposes; the verifier still decides.
  assert.equal(plan.kind, 'act');
  assert.equal(plan.objective.includes('verified'), true);
});

test('sensitive planning is refused by a remote transport and stays on the record', async t => {
  const g = gateway(t, { locality: 'remote', cost: 100 });
  const planner = createGovernedPlanner({ gateway: g, sensitivity: 'sensitive' });
  await assert.rejects(() => planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 }), /SENSITIVITY_EXCEEDS_LOCALITY/);
  const calls = g.calls(10);
  assert.equal(calls[0].state, 'refused');
  assert.equal(calls[0].reason, 'SENSITIVITY_EXCEEDS_LOCALITY');
});

test('the daily ceiling stops the planner before the transport is reached', async t => {
  const g = gateway(t, { cost: 100 });
  g.setDailyCeiling(100);
  const planner = createGovernedPlanner({ gateway: g });
  await planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 });
  await assert.rejects(() => planner.plan({ state: { run: { objective: 'x' } }, stepCount: 1 }), /DAILY_BUDGET_EXCEEDED/);
});

test('the planner has its own call bound', async t => {
  const g = gateway(t);
  const planner = createGovernedPlanner({ gateway: g, maxCalls: 1 });
  await planner.plan({ state: { run: { objective: 'x' } }, stepCount: 0 });
  const stopped = await planner.plan({ state: { run: { objective: 'x' } }, stepCount: 1 });
  assert.equal(stopped.kind, 'stop');
  assert.equal(stopped.reason, 'PLANNER_CALL_LIMIT');
});

test('a model-driven run holds an objective open across steps', async t => {
  const dir = fixture(t);
  const g = gateway(t);
  const runtime = openObjectiveRuntime(join(dir, 'runtime.sqlite'), { mode: 'offline-review', scope });
  t.after(() => runtime.close());
  const run = runtime.openRun({
    objective: 'total the invoice',
    criteria: [{ id: 'sum', statement: 'a verified receipt exists' }],
    bounds,
    plan: { step: 1 }
  });
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  let step = 0;
  const loopFactory = () => {
    step += 1;
    const transport = {
      async complete() {
        if (step === 1) return { text: '', toolCalls: [{ id: 'call_1', name: 'math.sum', arguments: { values: [40] } }] };
        return { text: 'The invoice total is 40.', toolCalls: [] };
      }
    };
    const authorizer = { authorize: call => ({ decision: 'approved', callId: call.id, tool: call.name, arguments: call.arguments, grantId: 'grant-' + call.id }) };
    return createAgentLoop({ transport, authorizer });
  };
  const verifier = { verify: ({ receipts }) => ({ objectiveVerified: receipts.length > 0, verificationHash: 'b'.repeat(64) }) };
  const result = await runObjective({ runtime, runId: run.id, planner, loopFactory, verifier });
  assert.equal(result.state, 'completed');
  assert.equal(result.steps.length, 1);
  // The plan came from the model through the gateway, not from a caller.
  assert.equal(g.status().calls, 1);
  assert.equal(runtime.state(run.id).run.state, 'completed');
});

test('a json transport adapter bridges a local model to the gateway', async () => {
  const adapter = createJsonTransportAdapter({ generate: async () => JSON.stringify({ action: 'stop', reason: 'nothing to do' }) });
  const turn = await adapter.complete({ payload: { system: 's', messages: [{ role: 'user', content: 'x' }] }, maxTokens: 256 });
  assert.equal(JSON.parse(turn.text).action, 'stop');
  assert.deepEqual(turn.toolCalls, []);
});
