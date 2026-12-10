import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runRealModelPlanner, createLocalModelTransport, REAL_MODEL_MISSION, REAL_MODEL_PLANNER_SCHEMA } from '../src/real-model-planner.mjs';
import { openInferenceGateway } from '../src/inference-gateway.mjs';
import { createGovernedPlanner } from '../src/governed-planner.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scope = { actor: 'operator', tenant: 'local' };
const digest = 'a'.repeat(64);

const root = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-real-model-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the real model run is refused without an operator confirmation', async () => {
  // The run reaches a model server, so it is never entered by accident.
  await assert.rejects(() => runRealModelPlanner({ model: 'qwen2.5:1.5b' }), /REAL_MODEL_NOT_CONFIRMED/);
  await assert.rejects(() => runRealModelPlanner({ model: 'qwen2.5:1.5b', confirmed: false }), /REAL_MODEL_NOT_CONFIRMED/);
  await assert.rejects(() => runRealModelPlanner({ model: 'qwen2.5:1.5b', confirmed: 'yes' }), /REAL_MODEL_NOT_CONFIRMED/);
});

test('a model that is not named is refused rather than defaulted', async () => {
  await assert.rejects(() => runRealModelPlanner({ confirmed: true }), /INVALID_LOCAL_MODEL/);
  await assert.rejects(() => runRealModelPlanner({ model: '', confirmed: true }), /INVALID_LOCAL_MODEL/);
  await assert.rejects(() => runRealModelPlanner({ model: 7, confirmed: true }), /INVALID_LOCAL_MODEL/);
  assert.throws(() => createLocalModelTransport({}), /INVALID_LOCAL_MODEL/);
  assert.throws(() => createLocalModelTransport({ model: '' }), /INVALID_LOCAL_MODEL/);
});

test('a run directory that is not a path is refused', async () => {
  await assert.rejects(() => runRealModelPlanner({ model: 'qwen2.5:1.5b', confirmed: true, dir: '' }), /INVALID_REAL_MODEL_DIR/);
  await assert.rejects(() => runRealModelPlanner({ model: 'qwen2.5:1.5b', confirmed: true, dir: 5 }), /INVALID_REAL_MODEL_DIR/);
});

test('the mission the model is asked to solve is stated once and frozen', () => {
  assert.equal(REAL_MODEL_PLANNER_SCHEMA, 'eternyx-real-model-planner-v1');
  assert.equal(Object.isFrozen(REAL_MODEL_MISSION), true);
  assert.equal(REAL_MODEL_MISSION.tool, 'math.sum');
  assert.equal(REAL_MODEL_MISSION.criteria.length, 1);
  assert.equal(REAL_MODEL_MISSION.criteria[0].statement, 'tool:math.sum.sum == 40');
  assert.equal(Object.isFrozen(REAL_MODEL_MISSION.criteria[0]), true);
});

test('the planner is told the shape of the tools it may use', async t => {
  const dir = fixture(t);
  const g = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope });
  t.after(() => g.close());
  let seen = null;
  const adapter = {
    complete: async request => {
      const payload = request.payload ?? request;
      seen = payload;
      const body = JSON.parse(payload.messages[0].content);
      const proposal = { action: 'step', objective: 'sum them' };
      if (body.tools[0]) { proposal.tool = body.tools[0].name; proposal.arguments = { values: [1, 2] }; }
      return { text: JSON.stringify(proposal), toolCalls: [], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } };
    }
  };
  g.registerTransport({ id: 'p', provider: 'fixture', model: 'fixture', digest, locality: 'local', costMicroUsd: 0, adapter });
  g.route('planning', 'p');
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  await planner.plan({ state: { run: { objective: 'sum them', criteria: [] }, receipts: [] }, stepCount: 0 });
  const body = JSON.parse(seen.messages[0].content);
  assert.equal(Array.isArray(body.tools), true);
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].name, 'math.sum');
  assert.equal(body.tools[0].inputSchema.type, 'object');
  // The catalog is filtered to what the operator allowed.
  const other = createGovernedPlanner({ gateway: g, allowedTools: ['text.stats'] });
  await other.plan({ state: { run: { objective: 'x', criteria: [] }, receipts: [] }, stepCount: 0 });
  const body2 = JSON.parse(seen.messages[0].content);
  assert.equal(body2.tools.length, 1);
  assert.equal(body2.tools[0].name, 'text.stats');
  const none = createGovernedPlanner({ gateway: g, allowedTools: [] });
  await none.plan({ state: { run: { objective: 'x', criteria: [] }, receipts: [] }, stepCount: 0 });
  const body3 = JSON.parse(seen.messages[0].content);
  assert.equal(body3.tools.length, 0);
});

test('a step that leaves out the objective inherits the mission objective', async t => {
  const dir = fixture(t);
  const g = openInferenceGateway(join(dir, 'gateway.sqlite'), { mode: 'offline-review', scope });
  t.after(() => g.close());
  const adapter = {
    complete: async () => ({
      text: JSON.stringify({ action: 'step', tool: 'math.sum', arguments: { values: [1, 2] } }),
      toolCalls: [],
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }
    })
  };
  g.registerTransport({ id: 'p', provider: 'fixture', model: 'fixture', digest, locality: 'local', costMicroUsd: 0, adapter });
  g.route('planning', 'p');
  const planner = createGovernedPlanner({ gateway: g, allowedTools: ['math.sum'] });
  const plan = await planner.plan({ state: { run: { objective: 'add exactly these integers', criteria: [] }, receipts: [] }, stepCount: 0 });
  assert.equal(plan.kind, 'act');
  assert.equal(plan.objective, 'add exactly these integers');
  // The plan says the wording was derived, not proposed.
  assert.equal(plan.plan.objectiveStated, false);
});

test('the operator CLI refuses to run an unconfirmed real model', () => {
  const result = spawnSync(process.execPath, [join(root, 'src', 'real-model-planner-cli.mjs'), 'run', '--model', 'qwen2.5:1.5b'], { encoding: 'utf8', env: { ...process.env, ETERNYX_ACCEPT_REAL_MODEL: '', ETERNYX_MODEL: '' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /REAL_MODEL_NOT_CONFIRMED/);
});

test('the operator CLI refuses a command it does not know', () => {
  const result = spawnSync(process.execPath, [join(root, 'src', 'real-model-planner-cli.mjs'), 'destroy'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_REAL_MODEL_COMMAND/);
});
