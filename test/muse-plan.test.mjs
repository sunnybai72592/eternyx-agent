import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, planDigest } from '../src/muse/plan.mjs';

const tool = { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } };
const respond = { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Done.' };
const approval = { id: 'step-1', kind: 'approval', title: 'Confirm', question: 'Proceed?', risk: 'medium' };
const good = { objective: 'measure red blue', steps: [tool, respond] };

test('a tool-then-respond plan validates', () => {
  assert.deepEqual(validatePlan(good), good);
});

test('a plan must end in a terminal step', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [tool] }), /INVALID_PLAN_TERMINAL/);
});

test('a terminal step before the end is unreachable', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [respond, { ...respond, id: 'step-3' }] }), /UNREACHABLE_PLAN_STEP/);
});

test('duplicate step ids are refused', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [{ ...tool }, { ...respond, id: 'step-1' }] }), /INVALID_PLAN_STEP/);
});

test('an unknown step kind is refused', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [{ id: 's1', kind: 'shell', title: 'x' }] }), /INVALID_PLAN_STEP/);
});

test('a tool name that is not a capability is refused', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [{ ...tool, tool: 'rm -rf' }, respond] }), /INVALID_PLAN_STEP/);
});

test('an input that is not a plain object is refused', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [{ ...tool, input: [1, 2] }, respond] }), /INVALID_PLAN_STEP/);
});

test('too many steps are refused', () => {
  const steps = Array.from({ length: 13 }, (_, i) => ({ ...tool, id: `s${i}` }));
  assert.throws(() => validatePlan({ objective: 'x', steps: [...steps, respond] }), /INVALID_PLAN/);
});

test('an approval step can sit before the terminal step', () => {
  const plan = { objective: 'x', steps: [approval, respond] };
  assert.deepEqual(validatePlan(plan), plan);
});

test('an integration may sit before the terminal response', () => {
  const integration = { id: 'step-1', kind: 'integration', title: 'List', capability: 'calendar.list', input: {} };
  const plan = { objective: 'x', steps: [integration, respond] };
  assert.deepEqual(validatePlan(plan), plan);
});

test('a response before a trailing integration is unreachable', () => {
  const integration = { id: 'step-3', kind: 'integration', title: 'List', capability: 'calendar.list', input: {} };
  assert.throws(() => validatePlan({ objective: 'x', steps: [respond, integration] }), /UNREACHABLE_PLAN_STEP/);
});

test('a plan cannot end in an approval', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [tool, { ...approval, id: 'step-2' }] }), /INVALID_PLAN_TERMINAL/);
});

test('an unknown approval risk is refused', () => {
  assert.throws(() => validatePlan({ objective: 'x', steps: [{ ...approval, risk: 'extreme' }, respond] }), /INVALID_PLAN_STEP/);
});

test('the plan digest is stable across key order', () => {
  const reordered = { steps: [tool, respond], objective: 'measure red blue' };
  assert.equal(planDigest(good), planDigest(reordered));
});

test('the plan digest changes when a step changes', () => {
  const changed = { objective: good.objective, steps: [{ ...tool, input: { text: 'red' } }, respond] };
  assert.notEqual(planDigest(good), planDigest(changed));
});
