import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostedModelPlanner, HOSTED_MODEL_PLANNER_SCHEMA } from '../src/muse/hosted-model-planner.mjs';
import { runHostedModelDrill, HOSTED_MODEL_DRILL_SCHEMA } from '../src/hosted-model-drill.mjs';
import { validatePlan } from '../src/muse/plan.mjs';

function remote(reply) {
  return { locality: 'remote', generate: async () => reply };
}

const validAnswer = JSON.stringify({
  objective: 'Add 12 and 25',
  steps: [
    { id: 'a', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
    { id: 'b', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
  ]
});

test('the hosted planner refuses an adapter that is not remote', () => {
  assert.throws(
    () => createHostedModelPlanner({ adapter: { locality: 'local', generate: async () => '' } }),
    { message: 'HOSTED_MODEL_ADAPTER_NOT_REMOTE' }
  );
});

test('the hosted planner refuses an adapter with no generate', () => {
  assert.throws(
    () => createHostedModelPlanner({ adapter: { locality: 'remote' } }),
    { message: 'INVALID_HOSTED_MODEL_ADAPTER' }
  );
});

test('the hosted planner returns a plan the closed schema accepts', async () => {
  const planner = createHostedModelPlanner({ adapter: remote(validAnswer), provider: 'hosted-candidate', model: 'openai-fast' });
  const result = await planner.propose({ objective: 'Add 12 and 25' });
  assert.equal(result.schema, HOSTED_MODEL_PLANNER_SCHEMA);
  assert.equal(result.locality, 'remote');
  assert.equal(result.provider, 'hosted-candidate');
  assert.equal(result.model, 'openai-fast');
  assert.equal(result.plan.steps[0].tool, 'math.sum');
  assert.deepEqual(validatePlan(result.plan), result.plan);
  assert.match(result.digest, /^[0-9a-f]{64}$/);
});

test('the hosted planner never turns an answer the schema rejects into a plan', async () => {
  const planner = createHostedModelPlanner({ adapter: remote('this is not a plan') });
  await assert.rejects(() => planner.propose({ objective: 'Add 12 and 25' }), { message: 'INVALID_MODEL_JSON' });
});

test('the hosted planner drops a step that names a tool this agent does not have', async () => {
  const planner = createHostedModelPlanner({
    adapter: remote(JSON.stringify({
      objective: 'Add 12 and 25',
      steps: [
        { id: 'a', kind: 'tool', title: 'Send', tool: 'mail.send', input: { to: 'a@b.c' } },
        { id: 'b', kind: 'tool', title: 'Sum', tool: 'math.sum', input: { values: [12, 25] } },
        { id: 'c', kind: 'respond', title: 'Answer', text: 'The total is 37.' }
      ]
    }))
  });
  const result = await planner.propose({ objective: 'Add 12 and 25' });
  assert.deepEqual(result.plan.steps.map(step => step.tool ?? step.kind), ['math.sum', 'respond']);
});

test('the hosted model drill runs its offline controls and makes no call', async () => {
  const report = await runHostedModelDrill({ live: false });
  assert.equal(report.schema, HOSTED_MODEL_DRILL_SCHEMA);
  assert.equal(report.live, false);
  assert.equal(report.call, null);
  assert.equal(report.status, 'passed');
  assert.equal(report.controls.rejectedAnswerBecomesNoPlan, true);
  assert.equal(report.controls.unknownToolStepDropped, true);
  assert.equal(report.controls.acceptedPlanIsValidated, true);
  assert.equal(report.controls.acceptedPlanHasDigest, true);
  assert.match(report.whatThisDoesNotClose, /What this does not close/);
});

test('the hosted model drill names the credential it did not have', async () => {
  const report = await runHostedModelDrill({ live: false });
  assert.equal(report.credential.held, false);
  assert.equal(report.credential.source, 'provider-anonymous-tier');
});

test('the hosted model drill reports a failed live call as failed', async () => {
  const failing = {
    locality: 'remote',
    provider: 'hosted-candidate',
    model: 'openai-fast',
    generate: async () => { throw new Error('HOSTED_PROVIDER_HTTP_ERROR'); },
    status: () => ({ lastHttpStatus: 500, lastModel: null })
  };
  const report = await runHostedModelDrill({ live: true, adapter: failing });
  assert.equal(report.status, 'failed');
  assert.equal(report.call.ok, false);
  assert.equal(report.call.error, 'HOSTED_PROVIDER_HTTP_ERROR');
  assert.equal(report.call.plan, null);
});

test('the hosted model drill records a live plan and its digest', async () => {
  const working = {
    locality: 'remote',
    provider: 'hosted-candidate',
    model: 'openai-fast',
    generate: async () => validAnswer,
    status: () => ({ lastHttpStatus: 200, lastModel: 'openai-fast' })
  };
  const report = await runHostedModelDrill({ live: true, adapter: working });
  assert.equal(report.status, 'passed');
  assert.equal(report.call.ok, true);
  assert.equal(report.call.httpStatus, 200);
  assert.match(report.call.digest, /^[0-9a-f]{64}$/);
  assert.equal(report.call.plan.steps[0].tool, 'math.sum');
});

test('the hosted model drill refuses an objective it cannot use', async () => {
  await assert.rejects(() => runHostedModelDrill({ live: false, objective: '  ' }), { message: 'INVALID_HOSTED_MODEL_OBJECTIVE' });
});
