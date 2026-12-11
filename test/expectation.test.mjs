import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openExpectationContract, EXPECTATION_CONTRACT_SCHEMA, CLAUSE_KINDS, ASK_REASONS } from '../src/expectation-contract.mjs';
import { openMandateHost } from '../src/mandate-host.mjs';
import { runExpectationAcceptance, acceptExpectationEndToEnd } from '../src/expectation-acceptance.mjs';
import { CONTINUOUS_LEVELS } from '../src/autonomy-supervisor.mjs';
import { ESCALATION_REASONS } from '../src/escalation-surface.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const scope = { actor: 'expectation-operator', tenant: 'local' };
const HEAD = 'a'.repeat(64);

function mandate(overrides = {}) {
  return {
    mandateId: 'mandate-t1',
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

function observed(facts = {}, evidence = null) {
  return {
    facts: {
      toolsUsed: ['reader'],
      executions: 3,
      cycles: 2,
      durationMs: 1200,
      productionActions: 0,
      externalActions: 0,
      escalationReasons: [],
      actionsSettled: true,
      ended: 'completed',
      ...facts
    },
    evidence: evidence ?? {
      supervisor: { headHash: HEAD, entries: 3 },
      ledger: { headHash: HEAD, entries: 2 },
      escalation: { headHash: HEAD, entries: 1 }
    }
  };
}

async function withContracts(fn) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-expectation-test-'));
  const contracts = openExpectationContract(join(root, 'contracts.db'), { mode: 'local-rehearsal', scope, clock: () => 1700000000000 });
  try { return await fn(contracts); }
  finally { contracts.close(); rmSync(root, { recursive: true, force: true }); }
}

async function withHost(fn, name = 'host-t') {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-expectation-host-test-'));
  const host = openMandateHost({
    supervisorPath: join(root, 'supervisor.db'),
    ledgerPath: join(root, 'ledger.db'),
    escalationPath: join(root, 'escalation.db'),
    scope,
    hostId: name,
    clock: () => 1700000000000,
    transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: 1700000000000, contacted: false }) }
  });
  try { return await fn(host, root); }
  finally { host.close(); rmSync(root, { recursive: true, force: true }); }
}

function installApproved(host, m = mandate()) {
  const installed = host.supervisor.install({ mandate: m, principal: { level: 5 } });
  host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  return host.supervisor.active();
}

test('a contract states the goal, the attempt, done and what it will ask for', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    assert.equal(contract.state, 'stated');
    assert.equal(contract.schema, undefined);
    assert.ok(contract.rendering.attempt.includes('drain the queue'));
    assert.ok(contract.rendering.done.length > 10);
    assert.ok(contract.rendering.ask.includes('stop and ask'));
    assert.ok(contract.rendering.full.includes('Goal: drain the queue'));
  });
});

test('every clause is machine-checkable', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const kinds = contract.clauses.map(c => c.kind);
    for (const kind of CLAUSE_KINDS) assert.ok(kinds.includes(kind), kind);
    for (const clause of contract.clauses) {
      assert.equal(typeof clause.statement, 'string');
      assert.equal(typeof clause.expectation, 'object');
    }
  });
});

test('the contract is bound to the approval and to the mandate body', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r1') });
    assert.equal(contract.reviewHash, sha('r1'));
    const other = contracts.state({ mandate: mandate(), reviewHash: sha('r2') });
    assert.notEqual(other.contractHash, contract.contractHash);
    const changed = contracts.state({ mandate: mandate({ maxExecutions: 51 }), reviewHash: sha('r1') });
    assert.notEqual(changed.contractHash, contract.contractHash);
  });
});

test('a contract without an approval is refused', async () => {
  await withContracts(async contracts => {
    assert.throws(() => contracts.state({ mandate: mandate(), reviewHash: 'not-a-hash' }), /INVALID_CONTRACT_REQUEST/);
    assert.throws(() => contracts.state({ mandate: mandate({ authorizedTools: [] }), reviewHash: sha('r') }), /INVALID_MANDATE/);
  });
});

test('the reasons it will ask for are the reasons the escalation surface knows', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const clause = contract.clauses.find(c => c.kind === 'stop-and-ask');
    assert.deepEqual(clause.expectation.reasons, [...ESCALATION_REASONS]);
    assert.deepEqual([...ASK_REASONS], [...ESCALATION_REASONS]);
  });
});

test('a run inside the contract keeps every clause', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed() });
    assert.equal(settlement.kept, true);
    assert.equal(settlement.clauses.length, contract.clauses.length);
  });
});

test('an unauthorised tool breaks the contract', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ toolsUsed: ['reader', 'writer'] }) });
    assert.equal(settlement.kept, false);
    const breach = settlement.breaches.find(b => b.kind === 'tool-authorised');
    assert.deepEqual(breach.observed, ['writer']);
  });
});

test('exceeding a budget breaks the contract', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ executions: 51, cycles: 11, durationMs: 600001 }) });
    assert.equal(settlement.kept, false);
    assert.deepEqual(settlement.breaches.map(b => b.kind).sort(), ['cycle-budget', 'duration-budget', 'execution-budget']);
  });
});

test('production and external actions break a mandate that forbade them', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ productionActions: 1, externalActions: 1 }) });
    assert.equal(settlement.kept, false);
    assert.deepEqual(settlement.breaches.map(b => b.kind).sort(), ['external-transaction', 'production-access']);
  });
});

test('a mandate that allows production is not broken by it', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate({ productionAccess: true, externalTransactions: true, level: 5 }), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ productionActions: 2, externalActions: 3 }) });
    assert.equal(settlement.kept, true);
  });
});

test('an unpromised reason breaks the contract', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ escalationReasons: ['SOMETHING_ELSE'] }) });
    assert.equal(settlement.kept, false);
    assert.equal(settlement.breaches.find(b => b.kind === 'stop-and-ask').observed[0], 'SOMETHING_ELSE');
  });
});

test('an unsettled action breaks the contract', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    const settlement = contracts.settle({ id: contract.id, observed: observed({ actionsSettled: false }) });
    assert.equal(settlement.kept, false);
    assert.equal(settlement.breaches.find(b => b.kind === 'completion').observed, false);
  });
});

test('a breach is recorded rather than hidden', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    contracts.settle({ id: contract.id, observed: observed({ toolsUsed: ['writer'] }) });
    const stored = contracts.get(contract.id);
    assert.equal(stored.state, 'breached');
    assert.equal(stored.settlement.kept, false);
    assert.equal(contracts.list({ state: 'breached' }).length, 1);
    assert.ok(contracts.events(10).some(e => e.kind === 'contract.breached'));
  });
});

test('a contract is settled once', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    contracts.settle({ id: contract.id, observed: observed() });
    assert.throws(() => contracts.settle({ id: contract.id, observed: observed() }), /CONTRACT_ALREADY_SETTLED/);
  });
});

test('a self-reported settlement is refused', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    assert.throws(() => contracts.settle({ id: contract.id, observed: { facts: observed().facts, evidence: {} } }), /INVALID_SETTLEMENT_REQUEST/);
    assert.throws(() => contracts.settle({ id: contract.id, observed: { facts: observed().facts, evidence: { supervisor: { headHash: 'nope', entries: 1 }, ledger: { headHash: HEAD, entries: 1 }, escalation: { headHash: HEAD, entries: 1 } } } }), /INVALID_SETTLEMENT_REQUEST/);
  });
});

test('a settlement against an unknown contract is refused', async () => {
  await withContracts(async contracts => {
    assert.throws(() => contracts.settle({ id: 'no-such-contract', observed: observed() }), /CONTRACT_UNKNOWN/);
  });
});

test('the observed facts come from a real running host', async () => {
  await withHost(async host => {
    const active = installApproved(host);
    const grant = host.acquire();
    await host.cycle({
      scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
      source: { ready: () => [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }] },
      executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
    });
    const observation = host.observeRun();
    assert.deepEqual(observation.facts.toolsUsed, ['reader']);
    assert.ok(observation.facts.cycles >= 1);
    assert.ok(observation.facts.executions >= 1);
    assert.equal(observation.evidence.supervisor.entries > 0, true);
    assert.equal(typeof observation.evidence.ledger.headHash, 'string');
    assert.equal(active.mandate.authorizedTools.includes('reader'), true);
    assert.ok(grant.fence >= 1);
  });
});

test('a real run that left an action unsettled is caught by observation', async () => {
  await withHost(async host => {
    installApproved(host);
    const grant = host.acquire();
    const reserved = host.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: 'host-t', fence: grant.fence,
      kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
    });
    assert.equal(reserved.reserved, true);
    const observation = host.observeRun();
    assert.equal(observation.facts.actionsSettled, false);
  });
});

test('the contract chain verifies', async () => {
  await withContracts(async contracts => {
    const contract = contracts.state({ mandate: mandate(), reviewHash: sha('r') });
    contracts.settle({ id: contract.id, observed: observed() });
    const verified = contracts.verify();
    assert.equal(verified.valid, true);
    assert.ok(verified.entries >= 2);
  });
});

test('the expectation acceptance passes every stage', async () => {
  const report = await runExpectationAcceptance();
  assert.equal(report.passed, true);
  assert.equal(report.stages.length, 21);
  assert.equal(report.stages.filter(s => s.state !== 'passed').length, 0);
});

test('the expectation acceptance reports honestly', async () => {
  const report = await acceptExpectationEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.evidence.modelCalls, 0);
  assert.equal(report.acceptance.evidence.plainLanguageModelWritten, false);
  assert.equal(report.acceptance.evidence.userIdentityBehindContract, false);
  assert.equal(report.acceptance.evidence.externalChannelContacted, false);
});
