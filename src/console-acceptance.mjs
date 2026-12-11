import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openObjectiveRuntime } from './objective-runtime.mjs';
import { openCostLedger, MICRO } from './cost-ledger.mjs';
import { openExpectationContract } from './expectation-contract.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openMissionConsole } from './mission-console.mjs';

// The mission console acceptance.
//
// What this measures is not that the console shows three panels. It measures
// that the promise, the progress and the reason can be read against each
// other on one screen, and that the console refuses rather than showing half
// a story: a broken chain yields nothing at all, an ambiguous mission yields
// nothing at all, and a question the record cannot answer is marked as such
// before an answer is offered.
//
// Every negative control here must fail. A console that cannot refuse is a
// dashboard with a story attached.
export const CONSOLE_ACCEPTANCE_SCHEMA = 'eternyx-console-acceptance-v1';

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

// A scenario is a set of real stores on disk. Every stage builds one from
// scratch and then reads the console, so nothing is asserted about a store
// that was not opened.
function scenario(root, name, options = {}) {
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const scope = { actor: 'console-operator', tenant: 'local' };
  const runtime = openObjectiveRuntime(join(root, `${name}-runtime.db`), { mode: 'offline-review', scope, clock: now, runId: MISSION });
  const ledger = openCostLedger(join(root, `${name}-ledger.db`), { clock: now });
  const contracts = openExpectationContract(join(root, `${name}-contracts.db`), { mode: 'local-rehearsal', scope, clock: now });
  const chainPath = join(root, `${name}-chain.db`);
  const chain = openAuditChain(chainPath, { key: Buffer.from('console-acceptance-signing-key-00001', 'utf8'), clock: now });

  runtime.openRun({
    objective: 'drain the queue',
    criteria: [{ id: 'queue-empty', statement: 'the queue is empty at the end' }],
    bounds: BOUNDS,
    plan: { steps: ['read the queue', 'settle each item'] }
  });
  let policy = null, approval = null, decision = null;
  if (options.decisions !== false) {
    policy = chain.append(scope, 'policy.set', { policyId: 'policy-1', rule: 'reads only', approvedBy: 'operator-1' }, { missionId: MISSION });
    approval = chain.append(scope, 'mandate.approved', { decisionId: 'approval-1', action: 'approved the mandate', reason: 'the operator asked for it', refs: [policy.seq] }, { missionId: MISSION });
    decision = chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue', tool: 'reader', outcome: 'ok', reason: 'the mandate required it', refs: [approval.seq] }, { missionId: MISSION });
  }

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
    contract = contracts.state({ mandate: mandate(), reviewHash: sha(`review-${name}`) });
    if (options.settle !== false) contracts.settle({ id: contract.id, observed: observed(options.settleOverrides ?? {}) });
  }

  if (options.complete === true) runtime.complete(MISSION, { objectiveVerified: options.verified !== false, verificationHash: sha(`verified-${name}`) });

  const sources = { runtime, ledger, contracts, chain };
  const close = () => { runtime.close(); ledger.close(); contracts.close(); chain.close(); };
  return { runtime, ledger, contracts, chain, chainPath, contract, sources, close, scope, decision, policy, approval };
}

export async function runConsoleAcceptance({ dir = null, scope = { actor: 'console-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-console-'));

  try {
    // 1. One screen shows the promise, the progress and the reason.
    stages.push(await stage('one-screen-shows-the-promise-the-progress-and-the-reason', async () => {
      const world = scenario(root, 'a', { complete: true });
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        if (!view.promise) deny('NO_PROMISE');
        if (view.progress.steps.done !== 2) deny('NO_PROGRESS');
        if (view.outcome.kind !== 'completed') deny('WRONG_OUTCOME:' + view.outcome.kind);
        if (view.decisions.length < 2) deny('NO_REASON');
        if (view.sources.length !== 3) deny('WRONG_SOURCES');
        return { goal: view.promise.goal, steps: view.progress.steps.done, outcome: view.outcome.kind, decisions: view.decisions.length, sources: view.sources.length };
      } finally { world.close(); }
    }));

    // 2. The promise shown is the contract's own rendering.
    stages.push(await stage('the-promise-shown-is-the-contracts-own-rendering', async () => {
      const world = scenario(root, 'b');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        const contract = world.contracts.list()[0];
        if (view.promise.attempt !== contract.rendering.attempt) deny('ATTEMPT_REWRITTEN');
        if (view.promise.done !== contract.rendering.done) deny('DONE_REWRITTEN');
        if (view.promise.ask !== contract.rendering.ask) deny('ASK_REWRITTEN');
        if (view.promise.contractHash !== contract.contractHash) deny('HASH_MISMATCH');
        return { attempt: view.promise.attempt, clauses: view.promise.clauses };
      } finally { world.close(); }
    }));

    // 3. The progress and the cost on the screen are the projection's.
    stages.push(await stage('the-progress-and-the-cost-are-the-projections', async () => {
      const world = scenario(root, 'c');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        if (view.cost.spentMicro !== 1 * MICRO) deny('WRONG_COST');
        if (view.cost.ceilingMicro !== 5 * MICRO) deny('WRONG_CEILING');
        if (view.progress.toolCalls.done !== 2) deny('WRONG_TOOL_CALLS');
        return { spentMicro: view.cost.spentMicro, ceilingMicro: view.cost.ceilingMicro, toolCalls: view.progress.toolCalls.done };
      } finally { world.close(); }
    }));

    // 4. The reason on the screen is the explanation's.
    stages.push(await stage('the-reason-on-the-screen-is-the-explanations', async () => {
      const world = scenario(root, 'd');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        const decision = view.decisions.find(d => d.decisionId === 'action-1');
        if (!decision) deny('NO_DECISION');
        if (decision.grounds.length !== 2) deny('WRONG_GROUNDS:' + decision.grounds.length);
        if (decision.grounds[0].event !== 'mandate.approved') deny('WRONG_GROUND');
        if (decision.grounds[1].event !== 'policy.set') deny('WRONG_SECOND_GROUND');
        return { decisionId: decision.decisionId, grounds: decision.grounds.length, ground: decision.grounds[0].event };
      } finally { world.close(); }
    }));

    // 5. A mission with no contract shows the absence, not an invented promise.
    stages.push(await stage('a-mission-with-no-contract-shows-the-absence', async () => {
      const world = scenario(root, 'e', { contract: false });
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        if (view.promise !== null) deny('PROMISE_INVENTED');
        if (!view.unknowns.some(u => u.includes('cannot show what it was promised'))) deny('ABSENCE_NOT_NAMED');
        return { promise: view.promise, unknowns: view.unknowns.length };
      } finally { world.close(); }
    }));

    // 6. A mission with no cost record shows the absence, not a zero.
    stages.push(await stage('a-mission-with-no-cost-record-shows-the-absence', async () => {
      const world = scenario(root, 'f', { cost: false });
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        if (view.cost.known !== false) deny('COST_PRESENT');
        if (view.cost.spentMicro !== null) deny('ZERO_REPORTED');
        return { known: view.cost.known, spentMicro: view.cost.spentMicro };
      } finally { world.close(); }
    }));

    // 7. A mission with no decision shows that the reason is missing.
    stages.push(await stage('a-mission-with-no-decision-shows-the-reason-is-missing', async () => {
      const world = scenario(root, 'g', { decisions: false });
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        // A record with no decision id cannot be explained.
        world.chain.append(world.scope, 'mission.note', { note: 'nothing decided here' }, { missionId: MISSION });
        const view = console.view({ missionId: MISSION });
        if (view.decisions.length !== 0) deny('DECISION_COUNT:' + view.decisions.length);
        if (!view.unknowns.some(u => u.includes('cannot show why'))) deny('NOT_NAMED');
        return { decisions: view.decisions.length, unknowns: view.unknowns.length };
      } finally { world.close(); }
    }));

    // 8. A broken chain yields nothing at all.
    stages.push(await stage('a-broken-chain-yields-nothing-at-all', async () => {
      const world = scenario(root, 'h');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const tamper = new DatabaseSync(world.chainPath);
        try {
          tamper.exec('DROP TRIGGER audit_no_update');
          tamper.prepare('UPDATE audit_entries SET payload=?').run(JSON.stringify({ objective: 'something else' }));
        } finally { tamper.close(); }
        const refusal = await refused(() => console.view({ missionId: MISSION }));
        if (refusal !== 'CONSOLE_CHAIN_INVALID') deny('NOT_REFUSED:' + refusal);
        const askRefusal = await refused(() => console.ask({ missionId: MISSION, decisionId: 'action-1', question: 'why did you do that' }));
        if (askRefusal !== 'EXPLANATION_CHAIN_INVALID') deny('ASK_NOT_REFUSED:' + askRefusal);
        return { refusal, askRefusal };
      } finally { world.close(); }
    }));

    // 9. A mission that was never run is refused.
    stages.push(await stage('a-mission-that-was-never-run-is-refused', async () => {
      const world = scenario(root, 'i');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const refusal = await refused(() => console.view({ missionId: 'mission-never-run' }));
        if (refusal !== 'CONSOLE_MISSION_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 10. Two contracts for one mission are refused as ambiguous.
    stages.push(await stage('two-contracts-for-one-mission-are-refused-as-ambiguous', async () => {
      const world = scenario(root, 'j');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        world.contracts.state({ mandate: mandate(), reviewHash: sha('review-j-other') });
        const refusal = await refused(() => console.view({ missionId: MISSION }));
        if (refusal !== 'CONSOLE_AMBIGUOUS') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 11. A question the record cannot answer is marked before it is answered.
    stages.push(await stage('a-question-the-record-cannot-answer-is-marked-first', async () => {
      const world = scenario(root, 'k');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const answer = console.ask({ missionId: MISSION, decisionId: 'action-1', question: 'was it the right thing to do' });
        if (answer.answerable !== false) deny('CLAIMED_ANSWERABLE');
        if (answer.reasons.length === 0) deny('NO_REASONS');
        if (!answer.refusedKinds.includes('was-it-right')) deny('NOT_REFUSED_KIND');
        if (!Array.isArray(answer.answer)) deny('NO_ANSWER');
        return { answerable: answer.answerable, reasons: answer.reasons.length, refusedKinds: answer.refusedKinds.length };
      } finally { world.close(); }
    }));

    // 12. The answer to a question the record can answer is cited.
    stages.push(await stage('the-answer-to-a-supported-question-is-cited', async () => {
      const world = scenario(root, 'l');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const answer = console.ask({ missionId: MISSION, decisionId: 'action-1', question: 'why did you do that' });
        const recorded = answer.answer.filter(s => s.kind === 'recorded');
        if (recorded.length === 0) deny('NO_RECORDED');
        for (const sentence of recorded) {
          if (!Array.isArray(sentence.cites) || sentence.cites.length === 0) deny('UNCITED');
        }
        if (answer.answer.length === 0) deny('NO_ANSWER');
        return { recorded: recorded.length, sentences: answer.answer.length };
      } finally { world.close(); }
    }));

    // 13. An unknown decision is refused rather than answered.
    stages.push(await stage('an-unknown-decision-is-refused-rather-than-answered', async () => {
      const world = scenario(root, 'm');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const refusal = await refused(() => console.ask({ missionId: MISSION, decisionId: 'no-such-decision', question: 'why did you do that' }));
        if (refusal !== 'DECISION_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { world.close(); }
    }));

    // 14. The same records show the same console.
    stages.push(await stage('the-same-records-show-the-same-console', async () => {
      const world = scenario(root, 'n');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const first = console.view({ missionId: MISSION });
        const second = console.view({ missionId: MISSION });
        if (first.consoleHash !== second.consoleHash) deny('NOT_REPRODUCIBLE');
        if (first.consoleHash.length !== 64) deny('BAD_HASH');
        return { hash: first.consoleHash };
      } finally { world.close(); }
    }));

    // 15. The console names what it cannot show.
    stages.push(await stage('the-console-names-what-it-cannot-show', async () => {
      const world = scenario(root, 'o', { cost: false, contract: false, settle: false });
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const view = console.view({ missionId: MISSION });
        if (view.unknowns.length < 3) deny('TOO_FEW_UNKNOWNS:' + view.unknowns.length);
        if (view.derivedFrom !== 'the recorded state only') deny('WRONG_SOURCE_CLAIM');
        return { unknowns: view.unknowns.length };
      } finally { world.close(); }
    }));

    // 16. The report names what was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const world = scenario(root, 'p');
      try {
        const console = openMissionConsole(world.sources, { mode: 'local-rehearsal', scope: world.scope });
        const evidence = console.evidence();
        if (evidence.missionConsoleExercised !== true) deny('NOT_EXERCISED');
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
      schema: CONSOLE_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        missionConsoleExercised: true,
        consoleAssembledFromRecords: true,
        consoleShowsPromiseProgressAndReasonTogether: true,
        consoleRefusesBrokenChain: true,
        consoleNamesWhatItCannotSay: true,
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
export async function acceptConsoleEndToEnd({ keep = false } = {}) {
  const acceptance = await runConsoleAcceptance({});
  return {
    schema: 'eternyx-console-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    missionConsoleExercised: acceptance.evidence.missionConsoleExercised
  };
}
