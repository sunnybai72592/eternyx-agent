import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  acceptBusinessMissionEndToEnd,
  runBusinessAcceptance,
  readRegister,
  businessFacts,
  createBusinessOutcomeAdjudicator,
  businessGraph,
  BUSINESS_CRITERIA,
  REVIEWED_REGISTER
} from '../src/business-acceptance.mjs';
import { openObjectiveQueue } from '../src/objective-queue.mjs';

function scope() { return { actor: 'release-operator', tenant: 'local' }; }

function dir() {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-business-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the business acceptance runs the whole mission and verifies every business outcome', async () => {
  const d = dir();
  try {
    const report = await runBusinessAcceptance({ dir: d.root, scope: scope(), key: randomBytes(48) });
    assert.equal(report.passed, true, JSON.stringify(report.stages));
    assert.equal(report.stages.length, 8);
    for (const stage of report.stages) assert.equal(stage.state, 'passed', JSON.stringify(stage));
    assert.equal(report.evidence.verifiedOutcomes.length, 4);
    for (const outcome of report.evidence.verifiedOutcomes) assert.equal(outcome.verdict, 'met');
    assert.equal(report.evidence.externalActions, false);
    assert.equal(report.evidence.hostedVerified, false);
    assert.equal(report.evidence.modelCalls, 0);
    assert.equal(report.evidence.reviewedRegister.total, 4250);
  } finally { d.cleanup(); }
});

test('the business verdict does not depend on the tools being right', async () => {
  const d = dir();
  try {
    const report = await runBusinessAcceptance({ dir: d.root, scope: scope(), key: randomBytes(48) });
    assert.equal(report.passed, true, JSON.stringify(report.stages));
    // The drifted mission is a real mission: every one of its eight steps ran
    // and every tool verified its own output. The business verdict is still a
    // failure, because the business truth did not move.
    const drift = report.evidence.driftControl;
    assert.equal(drift.state, 'not_verified');
    assert.equal(drift.reason, 'CRITERION_NOT_MET');
    assert.equal(drift.notMet, 1);
    const stage = report.stages.find(entry => entry.id === 'drifted-work-is-not-verified');
    assert.equal(stage.detail.toolsStillVerified, true);
    assert.equal(stage.detail.total.verdict, 'not_met');
  } finally { d.cleanup(); }
});

test('absent evidence is never a pass', async () => {
  const d = dir();
  try {
    const report = await runBusinessAcceptance({ dir: d.root, scope: scope(), key: randomBytes(48) });
    assert.equal(report.passed, true, JSON.stringify(report.stages));
    const stage = report.stages.find(entry => entry.id === 'missing-evidence-is-not-a-pass');
    assert.equal(stage.detail.state, 'insufficient_evidence');
    assert.equal(stage.detail.reason, 'NO_VERIFIED_RECEIPTS');
  } finally { d.cleanup(); }
});

test('the adjudicator knows the truth from the reviewed register, not from the receipts', () => {
  const truth = readRegister();
  assert.equal(truth.total, 4250);
  assert.equal(truth.emeaTotal, 2100);
  assert.equal(truth.amerTotal, 2150);
  assert.equal(truth.invoices, 4);
  assert.equal(truth.overdue, 0);
  // A receipt set that claims the right total but the wrong regional totals
  // is not a pass: the register is the arbiter.
  const receipts = [
    { taskId: 'read-register', tool: 'text.stats', status: 'verified', output: { characters: 10, words: 2, lines: 4 } },
    { taskId: 'count-invoices', tool: 'text.find', status: 'verified', output: { count: 4 } },
    { taskId: 'count-overdue', tool: 'text.find', status: 'verified', output: { count: 0 } },
    { taskId: 'count-emea', tool: 'text.find', status: 'verified', output: { count: 2 } },
    { taskId: 'count-amer', tool: 'text.find', status: 'verified', output: { count: 2 } },
    { taskId: 'sum-emea', tool: 'math.sum', status: 'verified', output: { sum: 2000 } },
    { taskId: 'sum-amer', tool: 'math.sum', status: 'verified', output: { sum: 2250 } },
    { taskId: 'summarize-all', tool: 'math.summary', status: 'verified', output: { count: 4, sum: 4250, min: 400, max: 1750 } }
  ];
  const adjudicator = createBusinessOutcomeAdjudicator({ truth });
  return adjudicator.adjudicate({ criterion: { id: 'receivables-total-is-right', statement: 'x' }, receipts })
    .then(outcome => {
      assert.equal(outcome.verdict, 'not_met');
      assert.equal(outcome.rationale, 'THE_WORK_DISAGREES_WITH_THE_REVIEWED_REGISTER');
    });
});

test('a missing fact is unknown, and an unknown criterion is unknown', async () => {
  const adjudicator = createBusinessOutcomeAdjudicator();
  const missing = await adjudicator.adjudicate({
    criterion: { id: 'receivables-total-is-right', statement: 'x' },
    receipts: [{ taskId: 'count-invoices', tool: 'text.find', status: 'verified', output: { count: 4 } }]
  });
  assert.equal(missing.verdict, 'unknown');
  assert.match(missing.rationale, /^EVIDENCE_MISSING:/);
  const unknown = await adjudicator.adjudicate({ criterion: { id: 'not-a-business-outcome', statement: 'x' }, receipts: [] });
  assert.equal(unknown.verdict, 'unknown');
  assert.equal(unknown.rationale, 'CRITERION_IS_NOT_A_BUSINESS_OUTCOME');
});

test('a fact that is not a verified receipt is not a fact', () => {
  const facts = businessFacts([
    { taskId: 'count-invoices', tool: 'text.find', status: 'failed', output: { count: 4 } },
    { taskId: 'summarize-all', tool: 'math.summary', status: 'verified', output: { count: 4, sum: 4250 } }
  ]);
  assert.equal(facts.invoiceCount, null);
  assert.equal(facts.summarySum, 4250);
  assert.equal(facts.summaryCount, 4);
});

test('the business criteria are business statements about the reviewed register', () => {
  assert.equal(BUSINESS_CRITERIA.length, 4);
  const ids = BUSINESS_CRITERIA.map(criterion => criterion.id);
  assert.deepEqual(ids, ['register-read-in-full', 'no-overdue-invoice', 'regional-split-is-complete', 'receivables-total-is-right']);
  for (const criterion of BUSINESS_CRITERIA) {
    assert.equal(typeof criterion.statement, 'string');
    assert.ok(criterion.statement.length > 20);
  }
  // The mission is eight reviewed steps with real dependencies.
  const graph = businessGraph();
  assert.equal(graph.tasks.length, 8);
  const ids2 = graph.tasks.map(task => task.id);
  assert.ok(ids2.includes('read-register'));
  assert.ok(ids2.includes('summarize-all'));
  const summarize = graph.tasks.find(task => task.id === 'summarize-all');
  assert.deepEqual([...summarize.dependsOn].sort(), ['sum-amer', 'sum-emea']);
  // The register is the one the acceptance reads.
  assert.equal(REVIEWED_REGISTER.length, 4);
});

test('the mission does not run before a human reviewed it', async () => {
  const d = dir();
  try {
    const store = openObjectiveQueue(join(d.root, 'queue.sqlite'), { mode: 'local-rehearsal' });
    try {
      const queue = store.scope(scope());
      const submitted = queue.submit({ eventId: 'unreviewed-business-mission', priority: 2, graph: businessGraph() });
      assert.equal(submitted.state, 'awaiting_review');
      assert.equal(queue.claimNext(), null);
      assert.throws(() => queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE wrong' }), /OBJECTIVE_APPROVAL_REQUIRED/);
      const approved = queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
      assert.equal(approved.state, 'approved');
      assert.ok(queue.claimNext());
    } finally {
      try { store.close(); } catch { /* a live claim keeps the store open */ }
    }
  } finally { d.cleanup(); }
});

test('the end-to-end entry point reports a passed acceptance', async () => {
  const report = await acceptBusinessMissionEndToEnd({});
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.passed, true);
  assert.equal(report.externalActions, false);
  assert.equal(report.hostedVerified, false);
});
