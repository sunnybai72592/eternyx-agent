import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openObjectiveRuntime } from '../src/objective-runtime.mjs';
import { openCostLedger, MICRO } from '../src/cost-ledger.mjs';
import { openExpectationContract } from '../src/expectation-contract.mjs';
import { openAuditChain } from '../src/audit-chain.mjs';
import { openMissionConsole, MISSION_CONSOLE_SCHEMA, CONSOLE_REFUSALS } from '../src/mission-console.mjs';
import { runConsoleAcceptance, acceptConsoleEndToEnd } from '../src/console-acceptance.mjs';

const scope = { actor: 'console-operator', tenant: 'local' };
const MISSION = 'mission-t1';
const sha = value => createHash('sha256').update(value).digest('hex');

function mandate(overrides = {}) {
  return {
    mandateId: MISSION,
    objective: 'drain the queue',
    level: 5,
    authorizedTools: ['reader'],
    maxCycles: 10,
    maxExecutions: 50,
    maxDurationMs: 600000,
    productionAccess: false,
    externalTransactions: false,
    ...overrides
  };
}

function observed(overrides = {}) {
  const facts = {
    toolsUsed: ['reader'],
    executions: 3,
    cycles: 2,
    durationMs: 1200,
    productionActions: 0,
    externalActions: 0,
    escalationReasons: [],
    actionsSettled: true,
    ended: 'completed',
    ...(overrides.facts ?? {})
  };
  return {
    facts,
    evidence: overrides.evidence ?? {
      supervisor: { headHash: 'a'.repeat(64), entries: 3 },
      ledger: { headHash: 'b'.repeat(64), entries: 2 },
      escalation: { headHash: 'a'.repeat(64), entries: 1 }
    }
  };
}

const BOUNDS = { maxSteps: 16, maxStepMs: 1000, maxTotalMs: 60000, maxToolCalls: 32 };

function withWorld(fn, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-console-test-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const runtime = openObjectiveRuntime(join(root, 'runtime.db'), { mode: 'offline-review', scope, clock: now, runId: MISSION });
  const ledger = openCostLedger(join(root, 'ledger.db'), { clock: now });
  const contracts = openExpectationContract(join(root, 'contracts.db'), { mode: 'local-rehearsal', scope, clock: now });
  const chainPath = join(root, 'chain.db');
  const chain = openAuditChain(chainPath, { key: Buffer.from('console-test-key-0123456789abcdef', 'utf8'), clock: now });
  try {
    runtime.openRun({
      objective: 'drain the queue',
      criteria: [{ id: 'queue-empty', statement: 'the queue is empty at the end' }],
      bounds: BOUNDS,
      plan: { steps: ['read the queue'] }
    });
    const policy = chain.append(scope, 'policy.set', { policyId: 'policy-1', rule: 'reads only' }, { missionId: MISSION });
    const approval = chain.append(scope, 'mandate.approved', { decisionId: 'approval-1', action: 'approved the mandate', reason: 'the operator asked for it', refs: [policy.seq] }, { missionId: MISSION });
    chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue', tool: 'reader', outcome: 'ok', reason: 'the mandate required it', refs: [approval.seq] }, { missionId: MISSION });
    for (let index = 1; index <= (options.steps ?? 2); index += 1) {
      runtime.commit(MISSION, {
        id: `step-${index}`,
        kind: 'act',
        plannedAgainst: runtime.stateHash(MISSION),
        plan: { attempt: index },
        result: { ok: true, toolCalls: 1 }
      });
    }
    if (options.cost !== false) {
      ledger.openMission(scope, MISSION, 5 * MICRO);
      ledger.reserve(scope, MISSION, 2 * MICRO);
      ledger.settle(scope, MISSION, 1 * MICRO);
    }
    if (options.contract !== false) {
      const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-test') });
      if (options.settle !== false) contracts.settle({ id: contract.id, observed: observed(options.settleOverrides ?? {}) });
    }
    if (options.complete === true) runtime.complete(MISSION, { objectiveVerified: options.verified !== false, verificationHash: sha('verdict-test') });
    const console_ = openMissionConsole({ runtime, ledger, contracts, chain }, { mode: 'local-rehearsal', scope });
    return fn({ runtime, ledger, contracts, chain, chainPath, console_ });
  } finally {
    runtime.close(); ledger.close(); contracts.close(); chain.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('one screen shows the promise, the progress and the reason', () => {
  withWorld(({ console_ }) => {
    const view = console_.view({ missionId: MISSION });
    assert.equal(view.schema, MISSION_CONSOLE_SCHEMA);
    assert.equal(view.derivedFrom, 'the recorded state only');
    assert.ok(view.promise);
    assert.equal(view.progress.steps.done, 2);
    assert.equal(view.cost.spentMicro, 1 * MICRO);
    assert.ok(view.decisions.length > 0);
  });
});

test('the promise shown is the contract own rendering', () => {
  withWorld(({ console_, contracts }) => {
    const view = console_.view({ missionId: MISSION });
    const contract = contracts.list()[0];
    assert.equal(view.promise.attempt, contract.rendering.attempt);
    assert.equal(view.promise.done, contract.rendering.done);
    assert.equal(view.promise.ask, contract.rendering.ask);
  });
});

test('a mission with no contract shows the absence rather than an invented promise', () => {
  withWorld(({ console_ }) => {
    const view = console_.view({ missionId: MISSION });
    assert.equal(view.promise, null);
    assert.ok(view.unknowns.some(u => u.includes('cannot show what it was promised')));
  }, { contract: false });
});

test('a mission with no cost record shows the absence rather than zero', () => {
  withWorld(({ console_ }) => {
    const view = console_.view({ missionId: MISSION });
    assert.equal(view.cost.known, false);
    assert.equal(view.cost.spentMicro, null);
  }, { cost: false });
});

test('a broken chain yields nothing at all', () => {
  withWorld(({ chainPath, console_ }) => {
    const tamper = new DatabaseSync(chainPath);
    try {
      tamper.exec('DROP TRIGGER audit_no_update');
      tamper.prepare('UPDATE audit_entries SET payload=?').run(JSON.stringify({ objective: 'something else' }));
    } finally { tamper.close(); }
    assert.throws(() => console_.view({ missionId: MISSION }), /CONSOLE_CHAIN_INVALID/);
  });
});

test('a mission that was never run is refused', () => {
  withWorld(({ console_ }) => {
    assert.throws(() => console_.view({ missionId: 'never-run' }), /CONSOLE_MISSION_UNKNOWN/);
  });
});

test('two contracts for one mission are refused as ambiguous', () => {
  withWorld(({ contracts, console_ }) => {
    contracts.state({ mandate: mandate(), reviewHash: sha('review-other') });
    assert.throws(() => console_.view({ missionId: MISSION }), /CONSOLE_AMBIGUOUS/);
  });
});

test('a question the record cannot answer is marked before it is answered', () => {
  withWorld(({ console_ }) => {
    const answer = console_.ask({ missionId: MISSION, decisionId: 'action-1', question: 'was it the right thing to do' });
    assert.equal(answer.answerable, false);
    assert.ok(answer.reasons.length > 0);
    assert.ok(answer.refusedKinds.includes('was-it-right'));
  });
});

test('the answer to a supported question is cited', () => {
  withWorld(({ console_ }) => {
    const answer = console_.ask({ missionId: MISSION, decisionId: 'action-1', question: 'why did you do that' });
    const recorded = answer.answer.filter(s => s.kind === 'recorded');
    assert.ok(recorded.length > 0);
    for (const sentence of recorded) assert.ok(sentence.cites.length > 0);
  });
});

test('an unknown decision is refused rather than answered', () => {
  withWorld(({ console_ }) => {
    assert.throws(() => console_.ask({ missionId: MISSION, decisionId: 'no-such-decision', question: 'why did you do that' }), /DECISION_UNKNOWN/);
  });
});

test('the same records show the same console', () => {
  withWorld(({ console_ }) => {
    const first = console_.view({ missionId: MISSION });
    const second = console_.view({ missionId: MISSION });
    assert.equal(first.consoleHash, second.consoleHash);
    assert.equal(first.consoleHash.length, 64);
  });
});

test('the console refuses to open outside a rehearsal', () => {
  withWorld(({ runtime, ledger, contracts, chain }) => {
    assert.throws(() => openMissionConsole({ runtime, ledger, contracts, chain }, { mode: 'locked', scope }), /MISSION_CONSOLE_LOCKED/);
  });
});

test('the surface refuses a source it cannot read', () => {
  assert.throws(() => openMissionConsole({ runtime: {}, ledger: {}, contracts: {}, chain: {} }, { mode: 'local-rehearsal', scope }), /INVALID_CONSOLE_SOURCE/);
});

test('the evidence claims no model and no checked world', () => {
  withWorld(({ console_ }) => {
    const evidence = console_.evidence();
    assert.equal(evidence.missionConsoleExercised, true);
    assert.equal(evidence.summaryModelWritten, false);
    assert.equal(evidence.modelCalls, 0);
    assert.equal(evidence.worldChecked, false);
    assert.equal(evidence.hostedVerified, false);
  });
});

test('the refusal list is fixed', () => {
  assert.ok(CONSOLE_REFUSALS.includes('CONSOLE_CHAIN_INVALID'));
  assert.ok(CONSOLE_REFUSALS.includes('CONSOLE_AMBIGUOUS'));
});

test('the acceptance passes end to end', async () => {
  const report = await acceptConsoleEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.filter(s => s.state !== 'passed').length, 0);
  const run = await runConsoleAcceptance();
  assert.equal(run.passed, true);
});
