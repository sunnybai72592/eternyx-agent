import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelGateway, scriptedGateway, functionGateway } from '../src/muse/model-gateway.mjs';

const plan = {
  objective: 'say hello',
  steps: [{ id: 'step-1', kind: 'respond', title: 'Answer', text: 'hello' }]
};

test('a scripted gateway returns plans in order', async () => {
  const gateway = createModelGateway({ adapter: scriptedGateway([plan, { ...plan, objective: 'second' }]) });
  assert.equal((await gateway.propose({})).objective, 'say hello');
  assert.equal((await gateway.propose({})).objective, 'second');
  assert.equal(gateway.calls(), 2);
});

test('the gateway budget is enforced and an attempt is counted', async () => {
  const gateway = createModelGateway({ adapter: scriptedGateway([plan, plan]), maxCalls: 1 });
  await gateway.propose({});
  await assert.rejects(() => gateway.propose({}), /MODEL_GATEWAY_BUDGET_EXHAUSTED/);
  assert.equal(gateway.calls(), 1);
});

test('a failing adapter still consumes an attempt', async () => {
  const gateway = createModelGateway({ adapter: functionGateway(() => { throw Error('adapter boom'); }) });
  await assert.rejects(() => gateway.propose({}), /adapter boom/);
  assert.equal(gateway.calls(), 1);
});

test('a closed gateway refuses further calls', async () => {
  const gateway = createModelGateway({ adapter: scriptedGateway([plan]) });
  gateway.close();
  await assert.rejects(() => gateway.propose({}), /MODEL_GATEWAY_CLOSED/);
});

test('an invalid plan from the adapter is refused before it is returned', async () => {
  const gateway = createModelGateway({ adapter: scriptedGateway([{ objective: 'x', steps: [] }]) });
  await assert.rejects(() => gateway.propose({}), /INVALID_PLAN/);
});

test('a missing adapter is refused', () => {
  assert.throws(() => createModelGateway({}), /MODEL_GATEWAY_REQUIRED/);
  assert.throws(() => createModelGateway({ adapter: { name: 'x' } }), /INVALID_MODEL_GATEWAY/);
});

test('a scripted gateway with no plans is refused', () => {
  assert.throws(() => scriptedGateway([]), /INVALID_MODEL_GATEWAY/);
});

test('a scripted gateway reports exhaustion', async () => {
  const adapter = scriptedGateway([plan]);
  await adapter.propose({});
  await assert.rejects(() => adapter.propose({}), /MODEL_GATEWAY_EXHAUSTED/);
});

test('a function gateway may be asynchronous', async () => {
  const adapter = functionGateway(async () => plan, { name: 'async-planner' });
  assert.equal(adapter.name, 'async-planner');
  assert.equal((await adapter.propose({})).objective, 'say hello');
});
