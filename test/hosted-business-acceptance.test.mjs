// The offline half of the hosted business acceptance.
//
// The acceptance itself runs against a real hosted PostgreSQL and is never
// exercised here, because a test that cannot reach the database cannot claim
// that the database was exercised. What is checked here is the part that can
// be checked without a network:
//
//   * the parity that matters: the hosted run uses the Phase AB graph and the
//     Phase AB adjudicator, not a graph and an adjudicator of its own;
//   * the dependency order is derived from the graph, not assumed;
//   * the database can recompute the two tools the business acceptance uses,
//     and the reviewed SQL proves it;
//   * the report is honest about what was exercised.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {root} from '../src/hosted-connection.mjs';
import {
  BUSINESS_CRITERIA,
  REVIEWED_REGISTER,
  businessGraph,
  createBusinessOutcomeAdjudicator,
  readRegister
} from '../src/business-acceptance.mjs';
import {dependencyOrder, HOSTED_BUSINESS_OWNER} from '../src/hosted-business-acceptance.mjs';

const candidate = readFileSync(join(root, 'db', 'supervised-candidate.sql'), 'utf8');
const acceptance = readFileSync(join(root, 'db', 'supervised-acceptance.sql'), 'utf8');
const module = readFileSync(join(root, 'src', 'hosted-business-acceptance.mjs'), 'utf8');

test('the hosted run uses the Phase AB graph, unchanged', () => {
  const graph = businessGraph();
  assert.equal(graph.tasks.length, 8);
  assert.deepEqual(graph.tasks.map(task => task.id), [
    'read-register',
    'count-invoices',
    'count-overdue',
    'count-emea',
    'count-amer',
    'sum-emea',
    'sum-amer',
    'summarize-all'
  ]);
  // The tools the business acceptance uses are the ones the hosted database
  // has to be able to recompute.
  assert.deepEqual([...new Set(graph.tasks.map(task => task.tool))].sort(), [
    'math.sum',
    'math.summary',
    'text.find',
    'text.stats'
  ]);
});

test('the reviewed SQL recomputes the tools the business acceptance uses', () => {
  assert.match(candidate, /ELSIF p_task->>'tool'='text\.find' THEN/);
  assert.match(candidate, /ELSIF p_task->>'tool'='math\.summary' THEN/);
  assert.match(candidate, /ELSIF t->>'tool'='text\.find' THEN/);
  assert.match(candidate, /ELSIF t->>'tool'='math\.summary' THEN/);
  // The acceptance proves the recomputation, so the proof is in the file the
  // hosted run actually applies.
  assert.match(acceptance, /text\.find recomputation wrong/);
  assert.match(acceptance, /math\.summary recomputation wrong/);
  assert.match(acceptance, /text\.find graph rejected/);
  assert.match(acceptance, /math\.summary graph rejected/);
});

test('the dependency order is derived from the graph', () => {
  const tasks = businessGraph().tasks;
  const order = dependencyOrder(tasks).map(task => task.id);
  assert.equal(order.length, 8);
  const seen = new Set();
  for (const id of order) {
    const task = tasks.find(entry => entry.id === id);
    for (const dependency of task.dependsOn) {
      assert.ok(seen.has(dependency), 'a step ran before the step it depends on');
    }
    seen.add(id);
  }
});

test('a graph with a dependency cycle is refused', () => {
  const tasks = [
    {id: 'a', dependsOn: ['b']},
    {id: 'b', dependsOn: ['a']}
  ];
  assert.throws(() => dependencyOrder(tasks), /BUSINESS_DEPENDENCY_CYCLE/);
});

test('the adjudicator is the Phase AB adjudicator, and it still refuses drifted work', async () => {
  const truth = readRegister();
  assert.equal(truth.total, 4250);
  assert.equal(truth.emeaCount, 2);
  assert.equal(truth.amerCount, 2);
  const adjudicator = createBusinessOutcomeAdjudicator({truth});
  const receipts = [
    {taskId: 'read-register', status: 'verified', tool: 'text.stats', output: {characters: 0, words: 0, lines: 4}},
    {taskId: 'count-invoices', status: 'verified', tool: 'text.find', output: {count: 4}},
    {taskId: 'count-overdue', status: 'verified', tool: 'text.find', output: {count: 0}},
    {taskId: 'count-emea', status: 'verified', tool: 'text.find', output: {count: 2}},
    {taskId: 'count-amer', status: 'verified', tool: 'text.find', output: {count: 2}},
    {taskId: 'sum-emea', status: 'verified', tool: 'math.sum', output: {sum: 2100}},
    {taskId: 'sum-amer', status: 'verified', tool: 'math.sum', output: {sum: 2150}},
    {taskId: 'summarize-all', status: 'verified', tool: 'math.summary', output: {count: 4, sum: 4250, min: 400, max: 1750}}
  ];
  for (const criterion of BUSINESS_CRITERIA) {
    const outcome = await adjudicator.adjudicate({criterion, receipts});
    assert.equal(outcome.verdict, 'met', criterion.id);
  }
  // The drift control: the same receipts with one unit missing are not met.
  const drifted = receipts.map(receipt =>
    receipt.taskId === 'sum-amer' ? {...receipt, output: {sum: 2140}} : receipt);
  const total = BUSINESS_CRITERIA.find(criterion => criterion.id === 'receivables-total-is-right');
  const outcome = await adjudicator.adjudicate({criterion: total, receipts: drifted});
  assert.equal(outcome.verdict, 'not_met');
});

test('the reviewed register is the business source of truth', () => {
  assert.equal(REVIEWED_REGISTER.length, 4);
  assert.equal(BUSINESS_CRITERIA.length, 4);
});

test('the hosted acceptance is honest about what it exercised', () => {
  assert.match(module, /hostedVerified: false/);
  assert.match(module, /report\.evidence\.hostedVerified = true/);
  assert.match(module, /modelCalls: 0/);
  assert.match(module, /externalActions: false/);
  assert.match(module, /What this does not close/);
  assert.match(module, /INVALID_CHECKPOINT/);
  assert.match(module, /CRITERION_NOT_MET/);
  assert.match(module, /NO_VERIFIED_RECEIPTS/);
});

test('the hosted acceptance owns a mission under a real identity', () => {
  assert.match(HOSTED_BUSINESS_OWNER.id, /^[0-9a-f-]{36}$/);
});
