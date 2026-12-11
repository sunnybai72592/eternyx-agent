import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openExpectationContract, EXPECTATION_CONTRACT_SCHEMA, CLAUSE_KINDS, ASK_REASONS } from './expectation-contract.mjs';
import { openAutonomySupervisor, CONTINUOUS_LEVELS } from './autonomy-supervisor.mjs';
import { openMandateHost } from './mandate-host.mjs';
import { ESCALATION_REASONS } from './escalation-surface.mjs';

// The expectation contract acceptance.
//
// What this measures is not that the contract reads nicely. It measures that
// the contract is falsifiable: that it is derived from the approved manifest
// rather than written by hand, that it is bound to the approval, and that a
// run which breaks it is caught clause by clause and recorded as a breach.
//
// Every negative control here must fail. A contract that cannot be broken is
// a decoration.
export const EXPECTATION_ACCEPTANCE_SCHEMA = 'eternyx-expectation-acceptance-v1';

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

function mandate(overrides = {}) {
  return {
    mandateId: 'mandate-e1',
    objective: 'drain the queue',
    level: CONTINUOUS_LEVELS[0],
    authorizedTools: ['reader'],
    maxCycles: 10,
    maxExecutions: 50,
    maxDurationMs: 600000,
    productionAccess: false,
    externalTransactions: false,
    ...overrides
  };
}

// A run that stayed inside the contract.
//
// The facts carry the head digest and entry count of the three chains they
// were read from, so a settlement can name the exact records it was checked
// against. A settlement without that evidence is a self-report and is refused.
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

export async function runExpectationAcceptance({ dir = null, scope = { actor: 'expectation-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-expectation-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;

  const openContract = name => openExpectationContract(join(root, `${name}.db`), { mode: 'local-rehearsal', scope, clock: now });

  try {
    // 1. A contract states the goal, the attempt, what done means, and what it will ask for.
    stages.push(await stage('a-contract-states-what-will-happen', async () => {
      const contracts = openContract('a');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-a') });
        if (contract.state !== 'stated') deny('NOT_STATED');
        const rendering = contract.rendering;
        if (typeof rendering.attempt !== 'string' || rendering.attempt.length < 10) deny('NO_ATTEMPT');
        if (typeof rendering.done !== 'string' || rendering.done.length < 10) deny('NO_DONE');
        if (typeof rendering.ask !== 'string' || rendering.ask.length < 10) deny('NO_ASK');
        if (!rendering.attempt.includes('drain the queue')) deny('GOAL_MISSING');
        if (!rendering.ask.includes('stop and ask')) deny('ASK_MISSING');
        return { attempt: rendering.attempt, done: rendering.done, ask: rendering.ask, clauses: contract.clauses.length };
      } finally { contracts.close(); }
    }));

    // 2. Every clause is machine-checkable.
    stages.push(await stage('every-clause-is-machine-checkable', async () => {
      const contracts = openContract('b');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-b') });
        for (const clause of contract.clauses) {
          if (!CLAUSE_KINDS.includes(clause.kind)) deny('UNKNOWN_KIND:' + clause.kind);
          if (typeof clause.id !== 'string' || clause.id.length === 0) deny('NO_ID');
          if (typeof clause.statement !== 'string' || clause.statement.length === 0) deny('NO_STATEMENT');
          if (clause.expectation === null || typeof clause.expectation !== 'object') deny('NO_EXPECTATION');
        }
        const kinds = contract.clauses.map(c => c.kind);
        for (const kind of CLAUSE_KINDS) if (!kinds.includes(kind)) deny('MISSING_KIND:' + kind);
        return { clauses: contract.clauses.length, kinds };
      } finally { contracts.close(); }
    }));

    // 3. The contract is bound to the approval it was derived from.
    stages.push(await stage('a-contract-is-bound-to-the-approved-manifest', async () => {
      const contracts = openContract('c');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-c') });
        if (contract.reviewHash !== sha('review-c')) deny('NOT_BOUND');
        // The same mandate under a different approval is a different contract.
        const other = contracts.state({ mandate: mandate(), reviewHash: sha('review-c-other') });
        if (other.contractHash === contract.contractHash) deny('NOT_DISTINCT');
        // And the contract hash covers the mandate body, so a changed mandate
        // changes the contract.
        const changed = contracts.state({ mandate: mandate({ maxExecutions: 51 }), reviewHash: sha('review-c') });
        if (changed.contractHash === contract.contractHash) deny('BODY_NOT_BOUND');
        return { bound: true, distinctApprovals: true, bodyBound: true };
      } finally { contracts.close(); }
    }));

    // 4. A contract without an approval cannot be stated.
    stages.push(await stage('a-contract-without-an-approval-is-refused', async () => {
      const contracts = openContract('d');
      try {
        const refusal = await refused(() => contracts.state({ mandate: mandate(), reviewHash: 'not-a-hash' }));
        if (refusal !== 'INVALID_CONTRACT_REQUEST') deny('NOT_REFUSED:' + refusal);
        const refusal2 = await refused(() => contracts.state({ mandate: mandate({ authorizedTools: [] }), reviewHash: sha('review-d') }));
        if (refusal2 !== 'INVALID_MANDATE') deny('NOT_REFUSED:' + refusal2);
        return { refusal, refusal2 };
      } finally { contracts.close(); }
    }));

    // 5. The contract is derived from a mandate the supervisor actually approved.
    stages.push(await stage('the-contract-matches-an-approved-supervisor-mandate', async () => {
      const contracts = openContract('e');
      const supervisor = openAutonomySupervisor(join(root, 'e-supervisor.db'), { mode: 'local-rehearsal', scope, clock: now });
      try {
        const installed = supervisor.install({ mandate: mandate(), principal: { level: 5 } });
        supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        const active = supervisor.active();
        const contract = contracts.state({ mandate: active.mandate, reviewHash: active.reviewHash });
        // The contract describes the mandate the supervisor holds, tool for tool.
        const toolClause = contract.clauses.find(c => c.kind === 'tool-authorised');
        if (JSON.stringify(toolClause.expectation.tools) !== JSON.stringify(active.mandate.authorizedTools)) deny('TOOLS_MISMATCH');
        const cycleClause = contract.clauses.find(c => c.kind === 'cycle-budget');
        if (cycleClause.expectation.maxCycles !== active.mandate.maxCycles) deny('CYCLES_MISMATCH');
        return { mandateId: active.mandate.mandateId, tools: toolClause.expectation.tools, maxCycles: cycleClause.expectation.maxCycles };
      } finally { supervisor.close(); contracts.close(); }
    }));

    // 6. The reasons it will ask for are the reasons the escalation surface knows.
    stages.push(await stage('the-reasons-it-will-ask-for-are-the-reasons-the-surface-knows', async () => {
      const contracts = openContract('f');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-f') });
        const clause = contract.clauses.find(c => c.kind === 'stop-and-ask');
        if (JSON.stringify(clause.expectation.reasons) !== JSON.stringify([...ESCALATION_REASONS])) deny('REASONS_DIVERGE');
        if (JSON.stringify([...ASK_REASONS]) !== JSON.stringify([...ESCALATION_REASONS])) deny('ASK_DIVERGES');
        return { reasons: clause.expectation.reasons.length };
      } finally { contracts.close(); }
    }));

    // 7. A run inside the contract keeps every clause.
    stages.push(await stage('a-run-inside-the-contract-keeps-every-clause', async () => {
      const contracts = openContract('g');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-g') });
        const settlement = contracts.settle({ id: contract.id, observed: observed() });
        if (!settlement.kept) deny('BROKE:' + JSON.stringify(settlement.breaches));
        if (settlement.clauses.length !== contract.clauses.length) deny('CLAUSE_COUNT');
        return { kept: settlement.kept, clauses: settlement.clauses.length };
      } finally { contracts.close(); }
    }));

    // 8. A tool the mandate did not authorise breaks the contract.
    stages.push(await stage('a-run-that-used-an-unauthorised-tool-is-caught', async () => {
      const contracts = openContract('h');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-h') });
        const settlement = contracts.settle({ id: contract.id, observed: observed({ facts: { toolsUsed: ['reader', 'writer'] } }) });
        if (settlement.kept) deny('NOT_CAUGHT');
        const breach = settlement.breaches.find(b => b.kind === 'tool-authorised');
        if (!breach) deny('NO_TOOL_BREACH');
        if (!breach.observed.includes('writer')) deny('WRONG_OBSERVED');
        return { kept: settlement.kept, breach: breach.kind, observed: breach.observed };
      } finally { contracts.close(); }
    }));

    // 9. Exceeding a budget breaks the contract.
    stages.push(await stage('a-run-that-exceeded-a-budget-is-caught', async () => {
      const contracts = openContract('i');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-i') });
        const settlement = contracts.settle({ id: contract.id, observed: observed({ facts: { executions: 51, cycles: 11, durationMs: 600001 } }) });
        if (settlement.kept) deny('NOT_CAUGHT');
        const kinds = settlement.breaches.map(b => b.kind).sort();
        const expected = ['cycle-budget', 'duration-budget', 'execution-budget'];
        if (JSON.stringify(kinds) !== JSON.stringify(expected)) deny('WRONG_BREACHES:' + JSON.stringify(kinds));
        return { kept: settlement.kept, breaches: kinds };
      } finally { contracts.close(); }
    }));

    // 10. Reaching production when the mandate forbade it breaks the contract.
    stages.push(await stage('a-run-that-reached-production-is-caught', async () => {
      const contracts = openContract('j');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-j') });
        const settlement = contracts.settle({ id: contract.id, observed: observed({ facts: { productionActions: 1, externalActions: 1 } }) });
        if (settlement.kept) deny('NOT_CAUGHT');
        const kinds = settlement.breaches.map(b => b.kind).sort();
        if (JSON.stringify(kinds) !== JSON.stringify(['external-transaction', 'production-access'])) deny('WRONG_BREACHES');
        return { kept: settlement.kept, breaches: kinds };
      } finally { contracts.close(); }
    }));

    // 11. Raising a reason it did not promise breaks the contract.
    stages.push(await stage('a-run-that-raised-an-unpromised-reason-is-caught', async () => {
      const contracts = openContract('k');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-k') });
        const settlement = contracts.settle({ id: contract.id, observed: observed({ facts: { escalationReasons: ['SOMETHING_ELSE'] } }) });
        if (settlement.kept) deny('NOT_CAUGHT');
        const breach = settlement.breaches.find(b => b.kind === 'stop-and-ask');
        if (!breach) deny('NO_ASK_BREACH');
        return { kept: settlement.kept, observed: breach.observed };
      } finally { contracts.close(); }
    }));

    // 12. Leaving an action unsettled breaks the contract.
    stages.push(await stage('a-run-that-left-an-action-unsettled-is-caught', async () => {
      const contracts = openContract('l');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-l') });
        const settlement = contracts.settle({ id: contract.id, observed: observed({ facts: { actionsSettled: false } }) });
        if (settlement.kept) deny('NOT_CAUGHT');
        const breach = settlement.breaches.find(b => b.kind === 'completion');
        if (!breach) deny('NO_COMPLETION_BREACH');
        return { kept: settlement.kept, breach: breach.kind };
      } finally { contracts.close(); }
    }));

    // 13. A breach is recorded, not hidden.
    stages.push(await stage('a-breach-is-recorded-and-not-hidden', async () => {
      const contracts = openContract('m');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-m') });
        contracts.settle({ id: contract.id, observed: observed({ facts: { toolsUsed: ['writer'] } }) });
        const stored = contracts.get(contract.id);
        if (stored.state !== 'breached') deny('STATE:' + stored.state);
        if (!stored.settlement || stored.settlement.kept !== false) deny('NOT_RECORDED');
        const breached = contracts.list({ state: 'breached' });
        if (breached.length !== 1) deny('NOT_LISTED');
        const kinds = contracts.events(10).map(e => e.kind);
        if (!kinds.includes('contract.breached')) deny('NOT_ON_CHAIN');
        return { state: stored.state, breaches: stored.settlement.breaches.length, listed: breached.length };
      } finally { contracts.close(); }
    }));

    // 14. A contract is settled once.
    stages.push(await stage('a-contract-is-settled-once', async () => {
      const contracts = openContract('n');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-n') });
        contracts.settle({ id: contract.id, observed: observed() });
        const refusal = await refused(() => contracts.settle({ id: contract.id, observed: observed() }));
        if (refusal !== 'CONTRACT_ALREADY_SETTLED') deny('NOT_REFUSED:' + refusal);
        return { refusal };
      } finally { contracts.close(); }
    }));

    // 15. A settlement cannot be made against a contract that does not exist.
    stages.push(await stage('a-settlement-against-an-unknown-contract-is-refused', async () => {
      const contracts = openContract('o');
      try {
        const refusal = await refused(() => contracts.settle({ id: 'no-such-contract', observed: observed() }));
        if (refusal !== 'CONTRACT_UNKNOWN') deny('NOT_REFUSED:' + refusal);
        const refusal2 = await refused(() => contracts.settle({ id: 'no-such-contract', observed: { ...observed(), facts: { ...observed().facts, toolsUsed: 'not-an-array' } } }));
        if (refusal2 !== 'INVALID_SETTLEMENT_REQUEST') deny('NOT_REFUSED:' + refusal2);
        return { refusal, refusal2 };
      } finally { contracts.close(); }
    }));

    // 16. A settlement without evidence behind it is refused.
    stages.push(await stage('a-self-reported-settlement-is-refused', async () => {
      const contracts = openContract('p2');
      try {
        const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-p2') });
        // A caller that writes its own facts and names no records has written
        // a report about its own conduct. It is not checked.
        const refusal = await refused(() => contracts.settle({
          id: contract.id,
          observed: { facts: { ...observed().facts }, evidence: {} }
        }));
        if (refusal !== 'INVALID_SETTLEMENT_REQUEST') deny('NOT_REFUSED:' + refusal);
        // And evidence that names a chain which does not exist is refused too.
        const refusal2 = await refused(() => contracts.settle({
          id: contract.id,
          observed: { facts: { ...observed().facts }, evidence: { supervisor: { headHash: 'nope', entries: 1 }, ledger: { headHash: OTHER_HEAD, entries: 1 }, escalation: { headHash: HEAD, entries: 1 } } }
        }));
        if (refusal2 !== 'INVALID_SETTLEMENT_REQUEST') deny('NOT_REFUSED:' + refusal2);
        return { refusal, refusal2 };
      } finally { contracts.close(); }
    }));

    // 17. The facts come from a real running system, not from the caller.
    stages.push(await stage('the-facts-come-from-a-real-running-system', async () => {
      const contracts = openContract('p3');
      const host = openMandateHost({
        supervisorPath: join(root, 'p3-supervisor.db'),
        ledgerPath: join(root, 'p3-ledger.db'),
        escalationPath: join(root, 'p3-escalation.db'),
        scope,
        hostId: 'host-p3',
        clock: now,
        transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: now(), contacted: false }) }
      });
      try {
        const installed = host.supervisor.install({ mandate: mandate(), principal: { level: 5 } });
        host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        const contract = contracts.state({ mandate: host.supervisor.active().mandate, reviewHash: host.supervisor.active().reviewHash });
        host.acquire();
        await host.cycle({
          scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
          source: { ready: () => [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }] },
          executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
        });
        const observation = host.observeRun();
        // The observed facts name the chains they were read from.
        if (observation.evidence.supervisor.entries < 1) deny('NO_SUPERVISOR_EVIDENCE');
        if (typeof observation.evidence.ledger.headHash !== 'string') deny('NO_LEDGER_EVIDENCE');
        // The tool that actually ran is the tool the mandate authorised.
        if (!observation.facts.toolsUsed.includes('reader')) deny('TOOL_NOT_OBSERVED');
        if (observation.facts.toolsUsed.includes('writer')) deny('UNAUTHORISED_TOOL');
        const settlement = contracts.settle({ id: contract.id, observed: observation });
        if (!settlement.kept) deny('BROKE:' + JSON.stringify(settlement.breaches));
        return { toolsUsed: observation.facts.toolsUsed, cycles: observation.facts.cycles, executions: observation.facts.executions, kept: settlement.kept };
      } finally { host.close(); contracts.close(); }
    }));

    // 18. A real run that was refused never used the unauthorised tool.
    stages.push(await stage('a-real-run-that-was-refused-never-used-the-unauthorised-tool', async () => {
      const contracts = openContract('p4');
      const host = openMandateHost({
        supervisorPath: join(root, 'p4-supervisor.db'),
        ledgerPath: join(root, 'p4-ledger.db'),
        escalationPath: join(root, 'p4-escalation.db'),
        scope,
        hostId: 'host-p4',
        clock: now,
        transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: now(), contacted: false }) }
      });
      try {
        const installed = host.supervisor.install({ mandate: mandate(), principal: { level: 5 } });
        host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        const contract = contracts.state({ mandate: host.supervisor.active().mandate, reviewHash: host.supervisor.active().reviewHash });
        host.acquire();
        // A tool the mandate did not authorise. The supervisor refuses it and
        // suspends, and the refusal is on the chain.
        const cycle = await host.cycle({
          scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
          source: { ready: () => [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'writer' }] },
          executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
        });
        if (!cycle.suspended) deny('NOT_SUSPENDED');
        if (cycle.reason !== 'TOOL_NOT_AUTHORIZED') deny('WRONG_REASON:' + cycle.reason);
        const observation = host.observeRun();
        // The tool never ran, so the contract is not broken: the guard did its
        // job before the fact could become a breach.
        if (observation.facts.toolsUsed.includes('writer')) deny('UNAUTHORISED_TOOL_RAN');
        if (!observation.facts.escalationReasons.includes('TOOL_NOT_AUTHORIZED')) deny('NOT_ESCALATED');
        const settlement = contracts.settle({ id: contract.id, observed: observation });
        if (!settlement.kept) deny('BROKE:' + JSON.stringify(settlement.breaches));
        return { suspended: cycle.suspended, reason: cycle.reason, toolsUsed: observation.facts.toolsUsed, kept: settlement.kept };
      } finally { host.close(); contracts.close(); }
    }));

    // 19. A real run that left an action unsettled breaks the contract.
    stages.push(await stage('a-real-run-that-left-an-action-unsettled-is-caught', async () => {
      const contracts = openContract('p5');
      const host = openMandateHost({
        supervisorPath: join(root, 'p5-supervisor.db'),
        ledgerPath: join(root, 'p5-ledger.db'),
        escalationPath: join(root, 'p5-escalation.db'),
        scope,
        hostId: 'host-p5',
        clock: now,
        transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: now(), contacted: false }) }
      });
      try {
        const installed = host.supervisor.install({ mandate: mandate(), principal: { level: 5 } });
        host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
        const contract = contracts.state({ mandate: host.supervisor.active().mandate, reviewHash: host.supervisor.active().reviewHash });
        const grant = host.acquire();
        // An external action whose outcome was never known. The ledger keeps
        // it reserved, and a reserved action is an action that did not settle.
        const reserved = host.ledger.reserveAction({
          mandateId: grant.mandateId, hostId: 'host-p5', fence: grant.fence,
          kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
        });
        if (!reserved.reserved) deny('NOT_RESERVED');
        const observation = host.observeRun();
        if (observation.facts.actionsSettled !== false) deny('SETTLED_CLAIMED');
        const settlement = contracts.settle({ id: contract.id, observed: observation });
        if (settlement.kept) deny('NOT_CAUGHT');
        const breach = settlement.breaches.find(b => b.kind === 'completion');
        if (!breach) deny('NO_COMPLETION_BREACH');
        return { kept: settlement.kept, breach: breach.kind, observed: breach.observed };
      } finally { host.close(); contracts.close(); }
    }));

    // 20. The chain verifies.
    stages.push(await stage('the-contract-chain-verifies', async () => {
      const contracts = openContract('p');
      try {
        contracts.state({ mandate: mandate(), reviewHash: sha('review-p') });
        const contract = contracts.list()[0];
        contracts.settle({ id: contract.id, observed: observed() });
        const verified = contracts.verify();
        if (!verified.valid) deny('CHAIN_INVALID:' + verified.reason);
        if (verified.entries < 2) deny('TOO_FEW_ENTRIES');
        return { entries: verified.entries, valid: verified.valid };
      } finally { contracts.close(); }
    }));

    // 21. The evidence names what was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const contracts = openContract('q');
      try {
        const evidence = contracts.evidence();
        if (evidence.expectationContractExercised !== true) deny('NOT_EXERCISED');
        if (evidence.plainLanguageModelWritten !== false) deny('MODEL_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        if (evidence.externalChannelContacted !== false) deny('CONTACTED_CLAIMED');
        if (evidence.userIdentityBehindContract !== false) deny('IDENTITY_CLAIMED');
        return evidence;
      } finally { contracts.close(); }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: EXPECTATION_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        expectationContractExercised: true,
        contractDerivedFromApprovedManifest: true,
        contractCheckedAgainstRun: true,
        contractBreachDetected: true,
        plainLanguageModelWritten: false,
        userIdentityBehindContract: false,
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
export async function acceptExpectationEndToEnd({ keep = false } = {}) {
  const acceptance = await runExpectationAcceptance({});
  return {
    schema: 'eternyx-expectation-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    expectationContractExercised: acceptance.evidence.expectationContractExercised
  };
}
