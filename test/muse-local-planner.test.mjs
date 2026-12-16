import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPlanner } from '../src/muse/local-planner.mjs';
import { validatePlan } from '../src/muse/plan.mjs';

test('the local planner measures a quoted text and answers', async () => {
  const planner = createLocalPlanner();
  const plan = await planner.propose({ objective: 'Measure the text "red blue"' });
  assert.deepEqual(plan.steps.map(step => step.kind), ['tool', 'respond']);
  assert.equal(plan.steps[0].tool, 'text.stats');
  assert.equal(plan.steps[0].input.text, 'red blue');
  assert.deepEqual(validatePlan(plan), plan);
});

test('the local planner asks for a configured integration instead of answering', async () => {
  const planner = createLocalPlanner({ integration: 'calendar.create' });
  const plan = await planner.propose({ objective: 'book a slot' });
  assert.deepEqual(plan.steps.map(step => step.kind), ['integration']);
  assert.equal(plan.steps[0].capability, 'calendar.create');
  assert.deepEqual(validatePlan(plan), plan);
});

test('the local planner refuses a malformed configuration', () => {
  assert.throws(() => createLocalPlanner({ name: 'bad name' }), /INVALID_LOCAL_PLANNER/);
  assert.throws(() => createLocalPlanner({ integration: 'not a capability' }), /INVALID_LOCAL_PLANNER/);
});

test('the local planner still proposes a valid plan without an objective', async () => {
  const planner = createLocalPlanner();
  const plan = await planner.propose({});
  assert.deepEqual(plan.steps.map(step => step.kind), ['respond']);
  assert.deepEqual(validatePlan(plan), plan);
});
