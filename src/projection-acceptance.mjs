import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openObjectiveRuntime } from './objective-runtime.mjs';
import { openCostLedger, MICRO } from './cost-ledger.mjs';
import { openExpectationContract } from './expectation-contract.mjs';
import { openAuditChain } from './audit-chain.mjs';

// The mission projection acceptance.
//
// What this measures is not that a projection looks complete. It measures that
// a projection is a reading of the records rather than a summary of them: that
// every fact names where it came from, that a missing record is reported as a
// missing record rather than as a zero, that an outcome is only definitive
// when the records make it so, and that a broken chain is refused instead of
// being projected around.
//
// Every negative control here must fail. A projection that cannot say "I do
// not know" is a narration wearing the costume of a report.
export const PROJECTION_ACCEPTANCE_SCHEMA = 'eternyx-projection-acceptance-v1';

const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

async function refused(fn) {
  try { await fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return null;
}

const MISSION = 'mission-alpha';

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

// The facts a settled contract is checked against.
const HEAD = 'a'.repeat(64);
const OTHER_HEAD = 'b'.repeat(64);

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
      supervisor: { headHash: HEAD, entries: 3 },
      ledger: { headHash: OTHER_HEAD, entries: 2 },
      escalation: { headHash: HEAD, entries: 1 }
    }
  };
}

const BOUNDS = { maxSteps: 16, maxStepMs: 1000, maxTotalMs: 60000, maxToolCalls: 32 };

// A scenario is a set of real stores on disk: an objective runtime with a run,
// a cost ledger with a mission, an expectation contract with a contract, and
// an audit chain with entries. Every stage builds one from scratch and then
// projects it, so nothing is asserted about a store that was not opened.
function scenario(root, name, options = {}) {
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const scope = { actor: 'projection-operator', tenant: 'local' };
  const runtime = openObjectiveRuntime(join(root, `${name}-runtime.db`), { mode: 'offline-review', scope, clock: now, runId: MISSION });
  const ledger = openCostLedger(join(root, `${name}-ledger.db`), { clock: now });
  const contracts = openExpectationContract(join(root, `${name}-contracts.db`), { mode: 'local-rehearsal', scope, clock: now });
  const chainPath = join(root, `${name}-chain.db`);
  const chain = openAuditChain(chainPath, { key: Buffer.from('projection-acceptance-signing-key-0001', 'utf8'), clock: now });

  const run = runtime.openRun({
    objective: 'drain the queue',
    criteria: [{ id: 'queue-empty', statement: 'the queue is empty at the end' }],
    bounds: BOUNDS,
    plan: { steps: ['read the queue', 'settle each item'] }
  });
  chain.append(scope, 'mission.started', { objective: 'drain the queue' }, { missionId: MISSION });

  const steps = options.steps ?? 2;
  for (let index = 1; index <= steps; index += 1) {
    runtime.commit(MISSION, {
      id: `step-${index}`,
      kind: index === steps ? 'verify' : 'act',
      plannedAgainst: runtime.stateHash(MISSION),
      plan: { attempt: index },
      result: { ok: true, toolCalls: 1 }
    });
  }

  if (options.complete === true) {
    runtime.complete(MISSION, { objectiveVerified: options.verified !== false, verificationHash: sha(`verified-${name}`) });
  }

  if (options.cost !== false) {
    ledger.openMission(scope, MISSION, options.ceiling ?? 5 * MICRO);
    ledger.reserve(scope, MISSION, 2 * MICRO);
    ledger.settle(scope, MISSION, 1 * MICRO);
  }

  let contract = null;
  if (options.contract !== false) {
    contract = contracts.state({ mandate: mandate(), reviewHash: sha(`review-${name}`) });
    if (options.settle !== false) {
      contracts.settle({ id: contract.id, observed: observed(options.settleOverrides ?? {}) });
    }
  }

  const sources = { runtime, ledger, contracts, chain };
  const close = () => { runtime.close(); ledger.close(); contracts.close(); chain.close(); };
  return { runtime, ledger, contracts, chain, chainPath, contract, sources, close, scope, now };
}

export async function runProjectionAcceptance({ dir = null, scope = { actor: 'projection-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-projection-'));

  try {
    // 1. A projection shows progress, cost, outcome and evidence.
    stages.push(await stage('a-projection-shows-progress-cost-outcome-and-evidence', async () => {
      const world = scenario(root, 'a', { complete: true });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        if (view.progress.steps.done !== 2) deny('NO_STEPS');
        if (view.cost.spentMicro !== 1 * MICRO) deny('NO_COST');
        if (view.outcome.kind !== 'completed') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (!view.evidence.chain.valid) deny('CHAIN_NOT_VALID');
        if (view.facts.length < 8) deny('TOO_FEW_FACTS');
        return { steps: view.progress.steps.done, spentMicro: view.cost.spentMicro, outcome: view.outcome.kind, facts: view.facts.length };
      } finally { world.close(); }
    }));

    // 2. Every fact names the source it was read from.
    stages.push(await stage('every-projected-fact-names-its-source', async () => {
      const world = scenario(root, 'b');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        const sources = new Set(view.facts.map(f => f.source));
        for (const fact of view.facts) {
          if (typeof fact.source !== 'string' || fact.source.length === 0) deny('NO_SOURCE');
          if (!['runtime', 'ledger', 'contract', 'chain'].includes(fact.source)) deny('UNKNOWN_SOURCE:' + fact.source);
          if (typeof fact.evidence !== 'string' || fact.evidence.length !== 64) deny('NO_EVIDENCE');
        }
        return { facts: view.facts.length, sources: [...sources].sort() };
      } finally { world.close(); }
    }));

    // 3. A mission with no cost record is reported as having no cost record.
    stages.push(await stage('a-mission-with-no-cost-record-is-absent-not-zero', async () => {
      const world = scenario(root, 'c', { cost: false });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        if (view.cost.known !== false) deny('COST_PRESENT');
        if (view.cost.spentMicro !== null) deny('ZERO_REPORTED:' + view.cost.spentMicro);
        if (!view.unknowns.some(u => u.includes('No cost'))) deny('ABSENCE_NOT_NAMED');
        if (view.facts.some(f => f.source === 'ledger')) deny('LEDGER_FACT_WITHOUT_RECORD');
        return { known: view.cost.known, unknowns: view.unknowns.length };
      } finally { world.close(); }
    }));

    // 4. The cost shows the ceiling beside the spend.
    stages.push(await stage('the-cost-shows-the-ceiling-beside-the-spend', async () => {
      const world = scenario(root, 'd', { ceiling: 10 * MICRO });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        if (view.cost.ceilingMicro !== 10 * MICRO) deny('WRONG_CEILING');
        if (view.cost.withinCeiling !== true) deny('NOT_WITHIN');
        if (view.cost.remainingMicro !== 10 * MICRO - 1 * MICRO) deny('WRONG_REMAINING');
        return { ceilingMicro: view.cost.ceilingMicro, spentMicro: view.cost.spentMicro, remainingMicro: view.cost.remainingMicro };
      } finally { world.close(); }
    }));

    // 5. A completed run with a verdict the verifier made projects a definitive outcome.
    stages.push(await stage('a-completed-run-projects-a-definitive-outcome', async () => {
      const world = scenario(root, 'e');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.runtime.complete(MISSION, { objectiveVerified: true, verificationHash: sha('verified-e') });
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'completed') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== true) deny('NOT_DEFINITIVE');
        if (view.outcome.promiseChecked !== true) deny('PROMISE_NOT_CHECKED');
        return { kind: view.outcome.kind, definitive: view.outcome.definitive, promiseChecked: view.outcome.promiseChecked };
      } finally { world.close(); }
    }));

    // 6. A run whose verifier said the objective was not met is not a success.
    stages.push(await stage('a-run-the-verifier-refused-is-not-a-success', async () => {
      const world = scenario(root, 'f');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.runtime.complete(MISSION, { objectiveVerified: false, verificationHash: sha('verified-f') });
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'not-verified') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== true) deny('NOT_DEFINITIVE');
        if (view.outcome.verdict.objectiveVerified !== false) deny('VERDICT_LOST');
        return { kind: view.outcome.kind, definitive: view.outcome.definitive };
      } finally { world.close(); }
    }));

    // 7. A breached contract outranks a completion.
    stages.push(await stage('a-breached-contract-outranks-a-completion', async () => {
      const world = scenario(root, 'g', { settleOverrides: { facts: { toolsUsed: ['reader', 'writer'] } } });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.runtime.complete(MISSION, { objectiveVerified: true, verificationHash: sha('verified-g') });
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'breached') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== true) deny('NOT_DEFINITIVE');
        if (view.outcome.breaches.length !== 1) deny('NO_BREACH');
        return { kind: view.outcome.kind, breaches: view.outcome.breaches.length };
      } finally { world.close(); }
    }));

    // 8. A run that is still open has no outcome.
    stages.push(await stage('a-run-that-is-still-open-has-no-outcome', async () => {
      const world = scenario(root, 'h');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'running') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== false) deny('DEFINITIVE_WHILE_RUNNING');
        if (!view.unknowns.some(u => u.includes('still running'))) deny('NOT_NAMED');
        return { kind: view.outcome.kind, definitive: view.outcome.definitive };
      } finally { world.close(); }
    }));

    // 9. A finished run whose contract was never settled has no definitive outcome.
    stages.push(await stage('a-finished-run-without-a-settlement-is-not-definitive', async () => {
      const world = scenario(root, 'i', { settle: false });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.runtime.complete(MISSION, { objectiveVerified: true, verificationHash: sha('verified-i') });
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'unsettled') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== false) deny('DEFINITIVE_WITHOUT_SETTLEMENT');
        if (!view.unknowns.some(u => u.includes('no one settled'))) deny('NOT_NAMED');
        return { kind: view.outcome.kind, definitive: view.outcome.definitive };
      } finally { world.close(); }
    }));

    // 10. An abandoned run is reported as abandoned.
    stages.push(await stage('an-abandoned-run-is-reported-as-abandoned', async () => {
      const world = scenario(root, 'j');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.runtime.abandon(MISSION, 'the operator stopped it');
        const view = projection.project({ missionId: MISSION });
        if (view.outcome.kind !== 'abandoned') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.outcome.definitive !== true) deny('NOT_DEFINITIVE');
        return { kind: view.outcome.kind, definitive: view.outcome.definitive };
      } finally { world.close(); }
    }));

    // 11. A broken chain is refused rather than projected around.
    stages.push(await stage('a-broken-chain-is-refused-rather-than-projected', async () => {
      const world = scenario(root, 'k');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        // Break the chain the way a rewrite would: the trigger that refuses
        // updates is dropped and a payload is changed underneath it.
        const tamper = new DatabaseSync(world.chainPath);
        try {
          tamper.exec('DROP TRIGGER audit_no_update');
          tamper.prepare('UPDATE audit_entries SET payload=?').run(JSON.stringify({ objective: 'something else' }));
        } finally { tamper.close(); }
        const refusal = await refused(() => projection.project({ missionId: MISSION }));
        if (refusal !== 'PROJECTION_CHAIN_INVALID') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 12. A mission that was never run is refused.
    stages.push(await stage('a-mission-that-was-never-run-is-refused', async () => {
      const world = scenario(root, 'l');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const refusal = await refused(() => projection.project({ missionId: 'mission-never-run' }));
        if (refusal !== 'PROJECTION_MISSION_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 13. Two contracts for one mission are refused as ambiguous.
    stages.push(await stage('two-contracts-for-one-mission-are-refused-as-ambiguous', async () => {
      const world = scenario(root, 'm');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.contracts.state({ mandate: mandate(), reviewHash: sha('review-m-other') });
        const refusal = await refused(() => projection.project({ missionId: MISSION }));
        if (refusal !== 'PROJECTION_AMBIGUOUS') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 14. The same records project to the same hash.
    stages.push(await stage('the-same-records-project-to-the-same-hash', async () => {
      const world = scenario(root, 'n');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const first = projection.project({ missionId: MISSION });
        const second = projection.project({ missionId: MISSION });
        if (first.projectionHash !== second.projectionHash) deny('NOT_REPRODUCIBLE');
        if (first.projectionHash.length !== 64) deny('BAD_HASH');
        return { hash: first.projectionHash };
      } finally { world.close(); }
    }));

    // 15. The projection names what it cannot say.
    stages.push(await stage('the-projection-names-what-it-cannot-say', async () => {
      const world = scenario(root, 'o', { cost: false, settle: false });
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = projection.project({ missionId: MISSION });
        if (view.unknowns.length < 2) deny('TOO_FEW_UNKNOWNS');
        if (view.derivedFrom !== 'the recorded state only') deny('WRONG_SOURCE_CLAIM');
        return { unknowns: view.unknowns.length };
      } finally { world.close(); }
    }));

    // 16. The report names what was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const world = scenario(root, 'p');
      try {
        const { openMissionProjection } = await import('./mission-projection.mjs');
        const projection = openMissionProjection(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const evidence = projection.evidence();
        if (evidence.missionProjectionExercised !== true) deny('NOT_EXERCISED');
        if (evidence.summaryModelWritten !== false) deny('MODEL_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        if (evidence.worldChecked !== false) deny('WORLD_CLAIMED');
        if (evidence.externalChannelContacted !== false) deny('CONTACTED_CLAIMED');
        if (evidence.hostedVerified !== false) deny('HOSTED_CLAIMED');
        return evidence;
      } finally { world.close(); }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: PROJECTION_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        missionProjectionExercised: true,
        projectionAssembledFromRecords: true,
        projectionNamesItsSourceForEveryFact: true,
        projectionReportsAbsenceRatherThanZero: true,
        projectionRefusesBrokenChain: true,
        projectionReproducible: true,
        summaryModelWritten: false,
        worldChecked: false,
        externalChannelContacted: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  } finally {
    if (!dir) { try { rmSync(root, { recursive: true, force: true }); } catch { /* the rehearsal directory is temporary */ } }
  }
}

// The operator-facing entry point.
export async function acceptProjectionEndToEnd({ keep = false } = {}) {
  const acceptance = await runProjectionAcceptance({});
  return {
    schema: 'eternyx-projection-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    missionProjectionExercised: acceptance.evidence.missionProjectionExercised
  };
}
