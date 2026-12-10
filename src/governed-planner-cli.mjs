import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInferenceGateway } from './inference-gateway.mjs';
import { createGovernedPlanner } from './governed-planner.mjs';

// Operator CLI for the governed planner.
//
// The planner decides what the next step of an objective is. It does so
// through the governed inference gateway, so every plan it produces is a
// recorded call with a routed transport, a stated sensitivity, a cost and a
// hash-chained entry.
//
//   rehearse   run the planner against a local fixture transport and print
//              the plan it produced. No network, no operator store touched.
//   plan      ask the planner for one step using the routed 'planning'
//              transport in ETERNYX_INFERENCE_GATEWAY_PATH. The call is
//              recorded in that gateway like any other.
//
// The planner never declares the objective complete. Only the verifier
// may do that.
const deny = code => { throw Error(code); };
const say = value => console.log(JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
const usage = 'node src/governed-planner-cli.mjs rehearse | plan';

const FIXTURE = { action: 'step', objective: 'sum the invoice total' };

async function rehearse() {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-planner-rehearsal-'));
  const path = join(dir, 'gateway.sqlite');
  const gateway = openInferenceGateway(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
  try {
    const adapter = { complete: async () => ({ text: JSON.stringify(FIXTURE), toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }) };
    gateway.registerTransport({ id: 'planner-rehearsal', provider: 'fixture', model: 'planner-rehearsal', digest: 'a'.repeat(64), locality: 'local', costMicroUsd: 0, adapter });
    gateway.route('planning', 'planner-rehearsal');
    const planner = createGovernedPlanner({ gateway, allowedTools: [] });
    const plan = await planner.plan({ state: { run: { objective: 'total the invoice', criteria: [] }, receipts: [] }, stepCount: 0 });
    say({ schema: 'eternyx-governed-planner-rehearsal-v1', plan, calls: planner.calls(), gateway: gateway.status() });
  } finally {
    gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function plan() {
  const path = process.env.ETERNYX_INFERENCE_GATEWAY_PATH;
  if (typeof path !== 'string' || path.length === 0) deny('GATEWAY_PATH_REQUIRED');
  const gateway = openInferenceGateway(path, { mode: 'offline-review', scope: { actor: 'local-operator', tenant: 'local' } });
  try {
    const objective = process.env.ETERNYX_PLANNER_OBJECTIVE;
    if (typeof objective !== 'string' || objective.length === 0) deny('PLANNER_OBJECTIVE_REQUIRED');
    const planner = createGovernedPlanner({ gateway, allowedTools: [] });
    const result = await planner.plan({ state: { run: { objective, criteria: [] }, receipts: [] }, stepCount: 0 });
    say({ schema: 'eternyx-governed-planner-v1', plan: result, calls: planner.calls() });
  } finally {
    gateway.close();
  }
}

async function main([command, ...extra]) {
  if ((!command || command === '--help') && extra.length === 0) { console.log(usage); return; }
  if (extra.length) deny('INVALID_PLANNER_COMMAND');
  if (!['rehearse', 'plan'].includes(command)) deny('INVALID_PLANNER_COMMAND');
  if (process.platform !== 'win32') process.umask(0o077);
  if (command === 'rehearse') await rehearse();
  else await plan();
}

try { await main(process.argv.slice(2)); }
catch (e) { console.error(typeof e.message === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(e.message) ? e.message : 'PLANNER_COMMAND_FAILED'); process.exitCode = 1; }
