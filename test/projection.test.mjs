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
import { openMissionProjection, MISSION_PROJECTION_SCHEMA, PROJECTION_OUTCOMES, PROJECTION_REFUSALS } from '../src/mission-projection.mjs';
import { runProjectionAcceptance, acceptProjectionEndToEnd } from '../src/projection-acceptance.mjs';

const scope = { actor: 'projection-operator', tenant: 'local' };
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
  const root = mkdtempSync(join(tmpdir(), 'eternyx-projection-test-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const runtime = openObjectiveRuntime(join(root, 'runtime.db'), { mode: 'offline-review', scope, clock: now, runId: MISSION });
  const ledger = openCostLedger(join(root, 'ledger.db'), { clock: now });
  const contracts = openExpectationContract(join(root, 'contracts.db'), { mode: 'local-rehearsal', scope, clock: now });
  const chainPath = join(root, 'chain.db');
  const chain = openAuditChain(chainPath, { key: Buffer.from('projection-test-key-0123456789abcdef', 'utf8'), clock: now });
  try {
    runtime.openRun({
      objective: 'drain the queue',
      criteria: [{ id: 'queue-empty', statement: 'the queue is empty at the end' }],
      bounds: BOUNDS,
      plan: { steps: ['read the queue'] }
    });
    chain.append(scope, 'mission.started', { objective: 'drain the queue' }, { missionId: MISSION });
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
      ledger.openMission(scope, MISSION, options.ceiling ?? 5 * MICRO);
      ledger.reserve(scope, MISSION, 2 * MICRO);
      ledger.settle(scope, MISSION, 1 * MICRO);
    }
    let contract = null;
    if (options.contract !== false) {
      contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-test') });
      if (options.settle !== false) contracts.settle({ id: contract.id, observed: observed(options.settleOverrides ?? {}) });
    }
    if (options.complete === true) runtime.complete(MISSION, { objectiveVerified: options.verified !== false, verificationHash: sha('verdict-test') });
    const projection = openMissionProjection({ runtime, ledger, contracts, chain }, { mode: 'local-rehearsal', scope });
    return fn({ runtime, ledger, contracts, chain, chainPath, contract, projection });
  } finally {
    runtime.close(); ledger.close(); contracts.close(); chain.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('the projection names the records and only the records', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.schema, MISSION_PROJECTION_SCHEMA);
    assert.equal(view.derivedFrom, 'the recorded state only');
    assert.equal(view.progress.steps.done, 2);
    assert.equal(view.cost.spentMicro, 1 * MICRO);
  });
});

test('every fact names the source it came from', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.ok(view.facts.length > 0);
    for (const fact of view.facts) {
      assert.ok(['runtime', 'ledger', 'contract', 'chain'].includes(fact.source));
      assert.equal(fact.evidence.length, 64);
    }
  });
});

test('a mission with no cost record reports the absence rather than zero', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.cost.known, false);
    assert.equal(view.cost.spentMicro, null);
    assert.ok(view.unknowns.some(u => u.includes('No cost')));
    assert.equal(view.facts.some(f => f.source === 'ledger'), false);
  }, { cost: false });
});

test('a run that is still open has no outcome', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'running');
    assert.equal(view.outcome.definitive, false);
  });
});

test('a completed run with a settled contract projects a definitive outcome', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'completed');
    assert.equal(view.outcome.definitive, true);
    assert.equal(view.outcome.promiseChecked, true);
  }, { complete: true });
});

test('a run the verifier refused is not a success', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'not-verified');
    assert.equal(view.outcome.definitive, true);
  }, { complete: true, verified: false });
});

test('a breach outranks a completion', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'breached');
    assert.equal(view.outcome.breaches.length, 1);
  }, { complete: true, settleOverrides: { facts: { toolsUsed: ['reader', 'writer'] } } });
});

test('a finished run whose contract was never settled is not definitive', () => {
  withWorld(({ projection }) => {
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'unsettled');
    assert.equal(view.outcome.definitive, false);
  }, { complete: true, settle: false });
});

test('an abandoned run is reported as abandoned', () => {
  withWorld(({ runtime, projection }) => {
    runtime.abandon(MISSION, 'the operator stopped it');
    const view = projection.project({ missionId: MISSION });
    assert.equal(view.outcome.kind, 'abandoned');
    assert.equal(view.outcome.definitive, true);
  });
});

test('a broken chain is refused rather than projected around', () => {
  withWorld(({ chainPath, projection }) => {
    const tamper = new DatabaseSync(chainPath);
    try {
      tamper.exec('DROP TRIGGER audit_no_update');
      tamper.prepare('UPDATE audit_entries SET payload=?').run(JSON.stringify({ objective: 'something else' }));
    } finally { tamper.close(); }
    assert.throws(() => projection.project({ missionId: MISSION }), /PROJECTION_CHAIN_INVALID/);
  });
});

test('a mission that was never run is refused', () => {
  withWorld(({ projection }) => {
    assert.throws(() => projection.project({ missionId: 'never-run' }), /PROJECTION_MISSION_UNKNOWN/);
  });
});

test('two contracts for one mission are refused as ambiguous', () => {
  withWorld(({ contracts, projection }) => {
    contracts.state({ mandate: mandate(), reviewHash: sha('review-other') });
    assert.throws(() => projection.project({ missionId: MISSION }), /PROJECTION_AMBIGUOUS/);
  });
});

test('the same records project to the same hash', () => {
  withWorld(({ projection }) => {
    const first = projection.project({ missionId: MISSION });
    const second = projection.project({ missionId: MISSION });
    assert.equal(first.projectionHash, second.projectionHash);
    assert.equal(first.projectionHash.length, 64);
  });
});

test('the projection refuses to open outside a rehearsal', () => {
  withWorld(({ runtime, ledger, contracts, chain }) => {
    assert.throws(() => openMissionProjection({ runtime, ledger, contracts, chain }, { mode: 'locked', scope }), /MISSION_PROJECTION_LOCKED/);
  });
});

test('the surface refuses a source it cannot read', () => {
  assert.throws(() => openMissionProjection({ runtime: {}, ledger: {}, contracts: {}, chain: {} }, { mode: 'local-rehearsal', scope }), /INVALID_PROJECTION_SOURCE/);
});

test('the evidence claims no model and no checked world', () => {
  withWorld(({ projection }) => {
    const evidence = projection.evidence();
    assert.equal(evidence.missionProjectionExercised, true);
    assert.equal(evidence.summaryModelWritten, false);
    assert.equal(evidence.modelCalls, 0);
    assert.equal(evidence.worldChecked, false);
    assert.equal(evidence.hostedVerified, false);
  });
});

test('the outcome and refusal lists are fixed', () => {
  assert.deepEqual(PROJECTION_OUTCOMES, ['running', 'completed', 'not-verified', 'breached', 'abandoned', 'unsettled']);
  assert.ok(PROJECTION_REFUSALS.includes('PROJECTION_CHAIN_INVALID'));
});

test('the acceptance passes end to end', async () => {
  const report = await acceptProjectionEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.filter(s => s.state !== 'passed').length, 0);
  const run = await runProjectionAcceptance();
  assert.equal(run.passed, true);
});
