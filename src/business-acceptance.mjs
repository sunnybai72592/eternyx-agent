// Business acceptance.
//
// The acceptance that existed before this one proved that the machinery
// works: a mission was reviewed, run under supervision, adjudicated and
// audited. What it did not prove is that the machinery can carry a real
// piece of business, because the mission it ran was `math.sum` over two
// hand-picked arrays and the only criterion was "the sum is 40". A verifier
// that can only say "40" cannot tell a business outcome from a coincidence.
//
// This module closes that gap with a mission that is an actual piece of
// accounting work, and with a verifier that is independent of the tools that
// produced the evidence.
//
// The mission: reconcile the EMEA/AMER invoice register.
//
//   INVOICE INV-1001 EMEA 1200
//   INVOICE INV-1002 EMEA 900
//   INVOICE INV-1003 AMER 1750
//   INVOICE INV-1004 AMER 400
//
// Reading that register is eight reviewed steps with real dependencies: the
// register is read once, the invoice count, the overdue count and the two
// regional counts are taken from that reading, the two regional totals are
// computed from the regional counts, and the overall summary is computed from
// the two regional totals. A step never runs before the step it depends on.
//
// The outcomes that must hold, in business language:
//
//   1. the whole register was read: four lines, four invoices;
//   2. no invoice is overdue;
//   3. the regional counts cover the register exactly: EMEA 2, AMER 2;
//   4. the receivables total is 4250, the two regional totals agree with it,
//      and the register's invoice count agrees with the summary's count.
//
// How the verification is independent of the tools:
//
//   The adjudicator never asks a tool what the right answer is. It carries its
//   own reading of the reviewed register and does its own arithmetic on it,
//   with plain JavaScript, and then compares what the receipts say with what
//   the register says. If the registry were wrong, or a receipt were
//   fabricated, or the work drifted from the reviewed source, the two would
//   disagree and the outcome would be `not_verified`.
//
// Two controls prove that the verdict is earned rather than assumed:
//
//   - The drift control runs a second mission whose register disagrees with
//     the reviewed register by one unit. Every tool still verifies its own
//     output, because the tools are right about the data they were given. The
//     business verdict is still `not_verified`, because the business truth
//     did not change.
//   - The missing-evidence control adjudicates with no receipts at all. The
//     answer is `insufficient_evidence`, never a pass.
//
// What this does not close: no model decided the steps and no model was
// consulted. The steps are the reviewed steps of this module, the mission
// runs entirely on local deterministic tools, no hosted model and no network
// was exercised, and `externalActions` is false because nothing outside this
// machine was touched.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openObjectiveQueue } from './objective-queue.mjs';
import { superviseNext } from './objective-supervisor.mjs';
import { createGraphSession } from './graph.mjs';
import { createObjectiveVerifier } from './objective-verifier.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openCostLedger } from './cost-ledger.mjs';
import { createPrincipalAuthority } from './principal.mjs';
import { scopeFromPrincipal, canonicalMissionIdFor } from './mission-identity.mjs';

export const BUSINESS_ACCEPTANCE_SCHEMA = 'eternyx-business-acceptance-v1';

const deny = code => { throw Error(code); };

// The reviewed register.
//
// This is the business source of truth. It is reviewed input: it is the
// register a person read and signed off, and every number below it is the
// number that register says.
export const REVIEWED_REGISTER = Object.freeze([
  Object.freeze({ id: 'INV-1001', region: 'EMEA', amount: 1200 }),
  Object.freeze({ id: 'INV-1002', region: 'EMEA', amount: 900 }),
  Object.freeze({ id: 'INV-1003', region: 'AMER', amount: 1750 }),
  Object.freeze({ id: 'INV-1004', region: 'AMER', amount: 400 })
]);

// The register as the business reads it: one invoice per line.
function registerText(entries) {
  return entries.map(entry => `INVOICE ${entry.id} ${entry.region} ${entry.amount}`).join('\n');
}

// The adjudicator's own reading of the reviewed register.
//
// This is deliberately not the tool registry and not the mission. It is a
// second, independent implementation of the business arithmetic: it parses
// the register text and adds the numbers up itself. The mission runs the
// tools; the adjudicator runs this. When the two disagree, one of them is
// wrong and the verdict says so.
export function readRegister(entries = REVIEWED_REGISTER) {
  const text = registerText(entries);
  const lines = text.split('\n');
  const invoices = [];
  for (const line of lines) {
    const match = /^INVOICE (\S+) (EMEA|AMER) (\d+)$/.exec(line);
    if (!match) continue;
    invoices.push({ id: match[1], region: match[2], amount: Number(match[3]) });
  }
  const region = name => invoices.filter(invoice => invoice.region === name);
  const sum = list => list.reduce((total, invoice) => total + invoice.amount, 0);
  const emea = region('EMEA');
  const amer = region('AMER');
  return Object.freeze({
    lines: lines.length,
    invoices: invoices.length,
    overdue: lines.filter(line => line.includes('OVERDUE')).length,
    emeaCount: emea.length,
    amerCount: amer.length,
    emeaTotal: sum(emea),
    amerTotal: sum(amer),
    total: sum(invoices),
    smallest: invoices.length ? Math.min(...invoices.map(invoice => invoice.amount)) : 0,
    largest: invoices.length ? Math.max(...invoices.map(invoice => invoice.amount)) : 0
  });
}

// The business criteria. Each one is a reviewed statement of an outcome, and
// each one names the facts it needs, so that a criterion whose evidence is
// missing is `unknown` rather than a pass.
const CRITERIA = Object.freeze([
  Object.freeze({
    id: 'register-read-in-full',
    statement: 'The whole invoice register was read: 4 lines, 4 invoices.',
    needs: Object.freeze(['lines', 'invoiceCount']),
    check: (facts, truth) => facts.lines === truth.lines && facts.invoiceCount === truth.invoices,
    rationale: 'REGISTER_WAS_READ_IN_FULL'
  }),
  Object.freeze({
    id: 'no-overdue-invoice',
    statement: 'No invoice in the register is overdue.',
    needs: Object.freeze(['overdueCount']),
    check: (facts, truth) => facts.overdueCount === truth.overdue,
    rationale: 'NO_INVOICE_IS_OVERDUE'
  }),
  Object.freeze({
    id: 'regional-split-is-complete',
    statement: 'The regional counts cover the register exactly: EMEA 2, AMER 2, 4 invoices in total.',
    needs: Object.freeze(['emeaCount', 'amerCount', 'invoiceCount']),
    check: (facts, truth) => facts.emeaCount === truth.emeaCount && facts.amerCount === truth.amerCount &&
      facts.emeaCount + facts.amerCount === facts.invoiceCount && facts.invoiceCount === truth.invoices,
    rationale: 'REGIONAL_COUNTS_COVER_THE_REGISTER'
  }),
  Object.freeze({
    id: 'receivables-total-is-right',
    statement: 'The receivables total is 4250, the EMEA and AMER totals agree with it, and the summary count agrees with the invoice count.',
    needs: Object.freeze(['summarySum', 'summaryCount', 'emeaTotal', 'amerTotal', 'invoiceCount']),
    check: (facts, truth) => facts.summarySum === truth.total && facts.summaryCount === facts.invoiceCount &&
      facts.emeaTotal === truth.emeaTotal && facts.amerTotal === truth.amerTotal &&
      facts.emeaTotal + facts.amerTotal === facts.summarySum,
    rationale: 'RECEIVABLES_TOTAL_AGREES_ACROSS_METHODS'
  })
]);

export const BUSINESS_CRITERIA = Object.freeze(CRITERIA.map(criterion => Object.freeze({ id: criterion.id, statement: criterion.statement })));

// The facts a receipt set carries, read from the receipts themselves.
//
// A fact that is not present is null. It is never guessed, and it is never
// replaced by the expectation: the expectation is what the reviewed register
// says, and the fact is what the work produced. Comparing the two is the
// whole point.
export function businessFacts(receipts) {
  if (!Array.isArray(receipts)) deny('INVALID_BUSINESS_RECEIPTS');
  const output = taskId => {
    const receipt = receipts.find(entry => entry && entry.status === 'verified' && entry.taskId === taskId);
    return receipt && receipt.output && typeof receipt.output === 'object' ? receipt.output : null;
  };
  const number = (taskId, field) => {
    const value = output(taskId);
    return value && Number.isSafeInteger(value[field]) ? value[field] : null;
  };
  const register = output('read-register');
  const summary = output('summarize-all');
  return Object.freeze({
    lines: register && Number.isSafeInteger(register.lines) ? register.lines : null,
    invoiceCount: number('count-invoices', 'count'),
    overdueCount: number('count-overdue', 'count'),
    emeaCount: number('count-emea', 'count'),
    amerCount: number('count-amer', 'count'),
    emeaTotal: number('sum-emea', 'sum'),
    amerTotal: number('sum-amer', 'sum'),
    summarySum: summary && Number.isSafeInteger(summary.sum) ? summary.sum : null,
    summaryCount: summary && Number.isSafeInteger(summary.count) ? summary.count : null
  });
}

// The independent adjudicator.
//
// It reads the reviewed register on its own and compares. It cannot be talked
// into a verdict: it has no notion of what the executor claimed, and a
// criterion it does not know is `unknown`.
export function createBusinessOutcomeAdjudicator({ truth = readRegister() } = {}) {
  if (!truth || typeof truth !== 'object') deny('INVALID_BUSINESS_TRUTH');
  return Object.freeze({
    async adjudicate({ criterion, receipts }) {
      const rule = CRITERIA.find(entry => entry.id === criterion?.id);
      if (!rule) return { verdict: 'unknown', rationale: 'CRITERION_IS_NOT_A_BUSINESS_OUTCOME' };
      const facts = businessFacts(receipts);
      const missing = rule.needs.filter(fact => facts[fact] === null);
      if (missing.length > 0) return { verdict: 'unknown', rationale: 'EVIDENCE_MISSING:' + missing.join('+') };
      try {
        return rule.check(facts, truth)
          ? { verdict: 'met', rationale: rule.rationale }
          : { verdict: 'not_met', rationale: 'THE_WORK_DISAGREES_WITH_THE_REVIEWED_REGISTER' };
      } catch {
        return { verdict: 'unknown', rationale: 'ADJUDICATOR_FAILED' };
      }
    }
  });
}

// The reviewed mission, as a graph of eight dependent steps.
export function businessGraph(entries = REVIEWED_REGISTER) {
  const text = registerText(entries);
  const emea = entries.filter(entry => entry.region === 'EMEA').map(entry => entry.amount);
  const amer = entries.filter(entry => entry.region === 'AMER').map(entry => entry.amount);
  const all = entries.map(entry => entry.amount);
  return {
    objective: 'Reconcile the EMEA/AMER invoice register and prove the receivables total',
    tasks: [
      { id: 'read-register', tool: 'text.stats', input: { text }, dependsOn: [] },
      { id: 'count-invoices', tool: 'text.find', input: { text, query: 'INVOICE' }, dependsOn: ['read-register'] },
      { id: 'count-overdue', tool: 'text.find', input: { text, query: 'OVERDUE' }, dependsOn: ['read-register'] },
      { id: 'count-emea', tool: 'text.find', input: { text, query: 'EMEA' }, dependsOn: ['read-register'] },
      { id: 'count-amer', tool: 'text.find', input: { text, query: 'AMER' }, dependsOn: ['read-register'] },
      { id: 'sum-emea', tool: 'math.sum', input: { values: emea }, dependsOn: ['count-emea'] },
      { id: 'sum-amer', tool: 'math.sum', input: { values: amer }, dependsOn: ['count-amer'] },
      { id: 'summarize-all', tool: 'math.summary', input: { values: all }, dependsOn: ['sum-emea', 'sum-amer'] }
    ]
  };
}

// One stage of the acceptance. A stage that throws is a failed stage, never
// an exception that escapes and takes the report with it.
async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

// Run one reviewed mission under the real supervisor and return the receipts
// the parent side verified.
async function runSupervised(store, queue, scope, { eventId, graph }) {
  const submitted = queue.submit({ eventId, priority: 2, graph });
  queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
  const settled = await superviseNext(store, scope, {});
  if (!settled || settled.state !== 'completed') deny('BUSINESS_MISSION_NOT_COMPLETED');
  const receipts = settled.result.tasks.map(task => task.receipt);
  return { submitted, settled, receipts };
}

// The whole business acceptance, in one process, with every store on disk
// afterwards.
export async function runBusinessAcceptance({
  dir,
  scope = { actor: 'release-operator', tenant: 'local' },
  key = randomBytes(48),
  clock = Date.now
} = {}) {
  if (typeof dir !== 'string' || dir.length === 0) deny('INVALID_ACCEPTANCE_DIR');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_ACCEPTANCE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_ACCEPTANCE_CLOCK');

  const stages = [];
  const truth = readRegister();
  const queuePath = join(dir, 'business-queue.sqlite');
  const auditPath = join(dir, 'business-audit.sqlite');
  const ledgerPath = join(dir, 'business-ledger.sqlite');

  // One identity for the whole acceptance, derived from a verified principal
  // rather than from a caller-supplied label.
  const authority = createPrincipalAuthority({ key, clock });
  const issued = authority.issue({ sub: scope.actor, tenant: scope.tenant, role: 'operator', ttlMs: 600000 });
  const missionScope = scopeFromPrincipal(authority.verify(issued.token));

  const audit = openAuditChain(auditPath, { key, clock });
  const ledger = openCostLedger(ledgerPath, { clock });
  const store = openObjectiveQueue(queuePath, { mode: 'local-rehearsal', clock });
  const queue = store.scope(missionScope);

  const verifier = createObjectiveVerifier({
    mode: 'offline-rehearsal',
    scope: missionScope,
    adjudicator: createBusinessOutcomeAdjudicator({ truth }),
    maxAdjudications: 8,
    clock
  });

  let objectiveId = null;
  let missionId = null;
  let verdict = null;
  let control = null;

  try {
    stages.push(await stage('intake-and-review', () => {
      const graph = businessGraph();
      const submitted = queue.submit({ eventId: 'business-reconciliation', priority: 2, graph });
      objectiveId = submitted.id;
      missionId = canonicalMissionIdFor(submitted.id);
      if (submitted.state !== 'awaiting_review') deny('BUSINESS_NOT_AWAITING_REVIEW');
      // The mission does not run before a human looked at it.
      let refused = false;
      try {
        queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE wrong-hash' });
      } catch (error) {
        refused = /OBJECTIVE_APPROVAL_REQUIRED/.test(error instanceof Error ? error.message : '');
      }
      if (!refused) deny('BUSINESS_APPROVAL_NOT_REQUIRED');
      const approved = queue.approve({ id: submitted.id, reviewHash: submitted.reviewHash, confirmation: 'APPROVE ' + submitted.reviewHash });
      if (approved.state !== 'approved') deny('BUSINESS_NOT_APPROVED');
      // The mission's books are opened before any work happens, under the same
      // mission id the rest of the run will use.
      ledger.openMission(missionScope, missionId, 100000);
      ledger.reserve(missionScope, missionId, 100000);
      audit.append(missionScope, 'mission.accepted', { objectiveId: submitted.id, reviewHash: submitted.reviewHash }, { missionId });
      return { objectiveId: submitted.id, missionId, reviewHash: submitted.reviewHash, tasks: graph.tasks.length };
    }));

    stages.push(await stage('supervised-multi-step-execution', async () => {
      const settled = await superviseNext(store, missionScope, {});
      if (!settled || settled.state !== 'completed') deny('BUSINESS_MISSION_NOT_COMPLETED');
      if (!settled.result || settled.result.externalActions !== false) deny('BUSINESS_EXTERNAL_ACTION');
      if (!Array.isArray(settled.result.tasks) || settled.result.tasks.length !== 8) deny('BUSINESS_TASK_COUNT');
      for (const task of settled.result.tasks) {
        if (task.state !== 'verified' || task.error !== null) deny('BUSINESS_TASK_NOT_VERIFIED');
      }
      // The checkpoints are the durable proof that the work happened: every
      // reviewed step has a receipt that the parent side re-verified before
      // it was written.
      const checkpoints = queue.checkpoints(objectiveId).map(entry => entry.taskId).sort();
      const expected = businessGraph().tasks.map(task => task.id).sort();
      if (checkpoints.join(',') !== expected.join(',')) deny('BUSINESS_CHECKPOINTS');
      audit.append(missionScope, 'mission.executed', { objectiveId, tasks: checkpoints, peakWorkers: settled.result.peakWorkers }, { missionId });
      return { state: settled.state, tasks: checkpoints, peakWorkers: settled.result.peakWorkers };
    }));

    // The dependency order is proved, not asserted.
    //
    // The same reviewed graph is run through the in-process graph session,
    // which reports every verified step as it happens, and the order of those
    // reports is checked against the reviewed dependency graph: a step that
    // depends on another is never verified before it.
    stages.push(await stage('dependency-order-is-enforced', async () => {
      const graph = businessGraph();
      const order = [];
      const session = createGraphSession(graph, {
        context: { actor: missionScope.actor, tenant: missionScope.tenant, resource: 'local-compute' },
        maxParallel: 2,
        timeoutMs: 5000,
        clock,
        onTaskVerified: async taskId => { order.push(taskId); }
      });
      session.approve(session.snapshot().reviewHash, 60000);
      const snapshot = await session.execute();
      if (snapshot.state !== 'completed') deny('BUSINESS_DEPENDENCY_RUN_FAILED');
      if (order.length !== graph.tasks.length) deny('BUSINESS_DEPENDENCY_RUN_INCOMPLETE');
      const seen = new Set();
      for (const taskId of order) {
        const task = graph.tasks.find(entry => entry.id === taskId);
        for (const dependency of task.dependsOn) {
          if (!seen.has(dependency)) deny('BUSINESS_DEPENDENCY_ORDER');
        }
        seen.add(taskId);
      }
      return { order, steps: graph.tasks.length };
    }));

    stages.push(await stage('independent-outcome-verification', async () => {
      const settled = queue.inspect(objectiveId);
      const receipts = settled.result.tasks.map(task => task.receipt);
      const result = await verifier.verify({
        objective: businessGraph().objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({ ...criterion })),
        receipts,
        final: null
      });
      verdict = result;
      if (result.state !== 'verified') deny('BUSINESS_OUTCOME_NOT_VERIFIED');
      if (result.objectiveVerified !== true) deny('BUSINESS_OUTCOME_NOT_VERIFIED');
      if (result.met !== BUSINESS_CRITERIA.length) deny('BUSINESS_CRITERIA_INCOMPLETE');
      if (result.criteria.some(criterion => criterion.verdict !== 'met')) deny('BUSINESS_CRITERIA_INCOMPLETE');
      audit.append(missionScope, 'mission.verified', { objectiveId, verificationHash: result.verificationHash, met: result.met }, { missionId });
      return {
        state: result.state,
        met: result.met,
        notMet: result.notMet,
        inconclusive: result.inconclusive,
        verificationHash: result.verificationHash,
        outcomes: result.criteria.map(criterion => ({ id: criterion.id, verdict: criterion.verdict, rationale: criterion.rationale }))
      };
    }));

    // The drift control.
    //
    // A second mission runs through the same supervisor with a register that
    // disagrees with the reviewed register by one unit. Every tool still
    // verifies its own output, because the tools are right about the data
    // they were given. The business verdict is still a failure, because the
    // business truth did not move.
    stages.push(await stage('drifted-work-is-not-verified', async () => {
      const drifted = REVIEWED_REGISTER.map((entry, index) => index === 3 ? { ...entry, amount: entry.amount - 10 } : { ...entry });
      const graph = businessGraph(drifted);
      const run = await runSupervised(store, queue, missionScope, { eventId: 'business-reconciliation-drift', graph });
      const result = await verifier.verify({
        objective: graph.objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({ ...criterion })),
        receipts: run.receipts,
        final: null
      });
      control = result;
      if (result.state !== 'not_verified') deny('BUSINESS_DRIFT_NOT_CAUGHT');
      if (result.reason !== 'CRITERION_NOT_MET') deny('BUSINESS_DRIFT_REASON');
      const total = result.criteria.find(criterion => criterion.id === 'receivables-total-is-right');
      if (!total || total.verdict !== 'not_met') deny('BUSINESS_DRIFT_CRITERION');
      // The tool layer is still perfectly happy: the drift is a business
      // failure, not a tool failure, and only the business verdict says so.
      if (run.settled.result.tasks.some(task => task.state !== 'verified')) deny('BUSINESS_DRIFT_TOOL_FAILURE');
      return {
        state: result.state,
        reason: result.reason,
        notMet: result.notMet,
        total: total ? { verdict: total.verdict, rationale: total.rationale } : null,
        toolsStillVerified: true
      };
    }));

    // The missing-evidence control.
    stages.push(await stage('missing-evidence-is-not-a-pass', async () => {
      const result = await verifier.verify({
        objective: businessGraph().objective,
        criteria: BUSINESS_CRITERIA.map(criterion => ({ ...criterion })),
        receipts: [],
        final: null
      });
      if (result.state !== 'insufficient_evidence') deny('BUSINESS_MISSING_EVIDENCE_ACCEPTED');
      if (result.reason !== 'NO_VERIFIED_RECEIPTS') deny('BUSINESS_MISSING_EVIDENCE_REASON');
      if (result.objectiveVerified !== false) deny('BUSINESS_MISSING_EVIDENCE_ACCEPTED');
      return { state: result.state, reason: result.reason };
    }));

    // What was and was not exercised.
    stages.push(await stage('no-external-action-and-no-hosted-model', async () => {
      const settled = queue.inspect(objectiveId);
      if (settled.result.externalActions !== false) deny('BUSINESS_EXTERNAL_ACTION');
      const books = ledger.state(missionScope, missionId);
      if (books.settledMicro !== 0) deny('BUSINESS_UNEXPECTED_SPEND');
      const events = audit.entries(missionScope, 100).map(entry => entry.event);
      for (const event of events) {
        if (/external|payment|email|publish/i.test(event)) deny('BUSINESS_EXTERNAL_ACTION');
      }
      return { externalActions: false, hostedVerified: false, modelCalls: 0, spentMicro: books.settledMicro, reservedMicro: books.reservedMicro };
    }));

    stages.push(await stage('audit-chain-recomputes', () => {
      const chain = audit.verify();
      if (!chain.valid) deny('BUSINESS_AUDIT_INVALID');
      const entries = audit.missionEntries(missionId);
      if (entries.length < 3) deny('BUSINESS_AUDIT_MISSION_MISSING');
      if (entries.some(entry => entry.missionId !== missionId)) deny('BUSINESS_AUDIT_MISSION_MISMATCH');
      return { entries: chain.entries, missionEntries: entries.length };
    }));
  } finally {
    try { store.close(); } catch { /* a live claim keeps the store open */ }
    try { ledger.close(); } catch { /* already closed */ }
    try { authority.close(); } catch { /* already closed */ }
    audit.close();
  }

  const failed = stages.filter(entry => entry.state !== 'passed');
  return {
    schema: BUSINESS_ACCEPTANCE_SCHEMA,
    passed: failed.length === 0,
    stages,
    evidence: {
      objectiveId,
      missionId,
      reviewedRegister: truth,
      tasks: 8,
      verifiedOutcomes: verdict ? verdict.criteria.map(criterion => ({ id: criterion.id, statement: criterion.statement, verdict: criterion.verdict })) : [],
      verificationHash: verdict ? verdict.verificationHash : null,
      driftControl: control ? { state: control.state, reason: control.reason, notMet: control.notMet } : null,
      externalActions: false,
      hostedVerified: false,
      modelCalls: 0
    }
  };
}

// The operator-facing entry point.
export async function acceptBusinessMissionEndToEnd({ dir, scope = { actor: 'release-operator', tenant: 'local' }, keep = false } = {}) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-business-acceptance-'));
  try {
    const acceptance = await runBusinessAcceptance({ dir: root, scope });
    return {
      schema: 'eternyx-business-acceptance-report-v1',
      state: acceptance.passed ? 'passed' : 'failed',
      acceptance,
      externalActions: false,
      hostedVerified: false
    };
  } finally {
    if (!keep && dir === undefined) rmSync(root, { recursive: true, force: true });
  }
}
