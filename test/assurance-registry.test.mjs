import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openAssuranceLedger, ASSURANCE_SCHEMA, ASSURANCE_CHECK_KINDS, CLAIM_KINDS, CLAIM_STATES, MANUAL_GATE, ASSURANCE_REFUSALS } from '../src/assurance-registry.mjs';
import { assuranceSuite, HOSTILE_CORPUS, BENIGN_CORPUS, publishedLedgerMatchesRecordCheck, PUBLISHED_LEDGER_GATE, REPOSITORY_ROOT } from '../src/assurance-suite.mjs';
import { assuranceClaims, ASSURANCE_CLAIMS } from '../src/assurance-claims.mjs';
import { ASSURANCE_OBJECTIVES, assuranceObjectives, assuranceObjectiveClaims } from '../src/assurance-objectives.mjs';
import { renderHonestyLedger, parseHonestyLedger, HONESTY_PUBLISHER_SCHEMA } from '../src/assurance-publisher.mjs';
import { runAssuranceAcceptance, acceptAssuranceEndToEnd } from '../src/assurance-acceptance.mjs';
import { readFileSync } from 'node:fs';

const scope = { actor: 'assurance-operator', tenant: 'local' };

function passingCheck(id = 'the-gate') {
  return { id, kind: 'audit', description: 'a check that passes', run: async () => ({ state: 'passed', detail: { ok: true }, evidence: { ok: true } }) };
}

function failingCheck(id = 'the-gate') {
  return { id, kind: 'audit', description: 'a check that fails', run: async () => ({ state: 'failed', detail: { reason: 'IT_FAILED' }, evidence: null }) };
}

function skippedCheck(id = 'the-gate') {
  return { id, kind: 'audit', description: 'a check that is skipped', run: async () => ({ state: 'skipped', detail: { reason: 'NOT_AVAILABLE' }, evidence: null }) };
}

const LIMITATION = { id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate' };
const CAPABILITY = { id: 'the-capability', kind: 'capability', statement: 'a capability the gate can prove', gate: 'the-gate' };

// A ledger in a temporary directory.
async function withLedger(fn, { checks = [], claims = [], objectives = [], clock } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  const path = join(root, 'assurance.db');
  let ledger = null;
  try {
    ledger = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, clock, checks, claims, objectives });
    return await fn({ ledger, path, root });
  } finally {
    if (ledger) ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('the registry is locked unless the rehearsal mode is named', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), { mode: 'locked', scope }), /ASSURANCE_LEDGER_LOCKED/);
    assert.throws(() => openAssuranceLedger(join(root, 'b.db'), { scope }), /ASSURANCE_LEDGER_LOCKED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a path that is not absolute', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger('relative.db', { mode: 'local-rehearsal', scope }), /INVALID_ASSURANCE_CONFIG/);
    assert.throws(() => openAssuranceLedger(join(root, 'a\0b.db'), { mode: 'local-rehearsal', scope }), /INVALID_ASSURANCE_CONFIG/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a scope that is not exactly actor and tenant', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), { mode: 'local-rehearsal', scope: { actor: 'a' } }), /INVALID_ASSURANCE_SCOPE/);
    assert.throws(() => openAssuranceLedger(join(root, 'b.db'), { mode: 'local-rehearsal', scope: { actor: 'a', tenant: 't', extra: 'x' } }), /INVALID_ASSURANCE_SCOPE/);
    assert.throws(() => openAssuranceLedger(join(root, 'c.db'), { mode: 'local-rehearsal', scope: { actor: 'a b', tenant: 't' } }), /INVALID_ASSURANCE_SCOPE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a clock that is not a function', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), { mode: 'local-rehearsal', scope, clock: 12345 }), /INVALID_ASSURANCE_CLOCK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a clock that goes backwards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  const path = join(root, 'a.db');
  let t = 1700000000000;
  const ledger = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, clock: () => t, checks: [passingCheck()] });
  try {
    await ledger.run();
    t = 1699999999999;
    await assert.rejects(() => ledger.run(), /INVALID_ASSURANCE_CLOCK/);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a check that cannot be run or read', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), { mode: 'local-rehearsal', scope, checks: [{ id: 'c', kind: 'audit', description: 'd' }] }), /INVALID_ASSURANCE_CHECK/);
    assert.throws(() => openAssuranceLedger(join(root, 'b.db'), { mode: 'local-rehearsal', scope, checks: [{ id: 'c', kind: 'nonsense', description: 'd', run: async () => ({}) }] }), /INVALID_ASSURANCE_CHECK/);
    assert.throws(() => openAssuranceLedger(join(root, 'c.db'), {
      mode: 'local-rehearsal',
      scope,
      checks: [
        { id: 'c', kind: 'audit', description: 'd', run: async () => ({}) },
        { id: 'c', kind: 'audit', description: 'd again', run: async () => ({}) }
      ]
    }), /DUPLICATE_ASSURANCE_ID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the registry refuses a duplicate claim id', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), {
      mode: 'local-rehearsal',
      scope,
      checks: [passingCheck()],
      claims: [LIMITATION, { ...LIMITATION, statement: 'a different limitation' }]
    }), /DUPLICATE_ASSURANCE_ID/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a claim with no gate is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), {
      mode: 'local-rehearsal',
      scope,
      checks: [passingCheck()],
      claims: [{ id: 'orphan', kind: 'limitation', statement: 'a limitation with nothing behind it', gate: 'no-such-gate' }]
    }), /ASSURANCE_CLAIM_WITHOUT_GATE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a capability may not be bound to the manual gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), {
      mode: 'local-rehearsal',
      scope,
      claims: [{ id: 'manual-capability', kind: 'capability', statement: 'a capability nobody can run', gate: MANUAL_GATE, procedure: 'a human does it' }]
    }), /ASSURANCE_CLAIM_WITHOUT_GATE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a manual limitation has to carry the procedure a human follows', () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  try {
    assert.throws(() => openAssuranceLedger(join(root, 'a.db'), {
      mode: 'local-rehearsal',
      scope,
      claims: [{ id: 'manual-limitation', kind: 'limitation', statement: 'a limitation no check can close', gate: MANUAL_GATE }]
    }), /INVALID_ASSURANCE_CLAIM/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a gate that ran and passed closes a limitation and upholds a capability', async () => {
  await withLedger(async ({ ledger }) => {
    const report = await ledger.run();
    assert.equal(report.status, 'passed');
    const published = ledger.ledger();
    assert.equal(published.find(entry => entry.id === 'the-limitation').state, 'closed');
    assert.equal(published.find(entry => entry.id === 'the-capability').state, 'upheld');
  }, { checks: [passingCheck()], claims: [LIMITATION, CAPABILITY] });
});

test('a gate that never ran proves nothing', async () => {
  await withLedger(async ({ ledger }) => {
    const published = ledger.ledger();
    assert.equal(published.find(entry => entry.id === 'the-limitation').state, 'open');
    assert.equal(published.find(entry => entry.id === 'the-capability').state, 'unproven');
    assert.equal(published.find(entry => entry.id === 'the-limitation').gateState, 'not-run');
  }, { checks: [passingCheck()], claims: [LIMITATION, CAPABILITY] });
});

test('a skipped gate proves nothing', async () => {
  await withLedger(async ({ ledger }) => {
    await ledger.run();
    const published = ledger.ledger();
    assert.equal(published.find(entry => entry.id === 'the-limitation').state, 'open');
    assert.equal(published.find(entry => entry.id === 'the-capability').state, 'unproven');
    assert.equal(published.find(entry => entry.id === 'the-limitation').gateState, 'skipped');
  }, { checks: [skippedCheck()], claims: [LIMITATION, CAPABILITY] });
});

test('a failed gate breaks a capability and keeps a limitation open', async () => {
  await withLedger(async ({ ledger }) => {
    const report = await ledger.run();
    assert.equal(report.status, 'failed');
    const published = ledger.ledger();
    assert.equal(published.find(entry => entry.id === 'the-limitation').state, 'open');
    assert.equal(published.find(entry => entry.id === 'the-capability').state, 'broken');
  }, { checks: [failingCheck()], claims: [LIMITATION, CAPABILITY] });
});

test('a limitation no check can close is permanent and keeps its procedure', async () => {
  await withLedger(async ({ ledger }) => {
    await ledger.run();
    const entry = ledger.ledger().find(item => item.id === 'the-permanent-one');
    assert.equal(entry.state, 'permanent');
    assert.equal(typeof entry.procedure, 'string');
  }, { checks: [passingCheck()], claims: [{ id: 'the-permanent-one', kind: 'limitation', statement: 'a limitation no check can close', gate: MANUAL_GATE, procedure: 'a person has to look at it' }] });
});

test('a check that throws is a failed check, not a crashed run', async () => {
  await withLedger(async ({ ledger }) => {
    const report = await ledger.run();
    assert.equal(report.status, 'failed');
    const result = report.results.find(entry => entry.id === 'the-thrower');
    assert.equal(result.state, 'failed');
    assert.equal(result.detail.reason, 'THE_CHECK_BROKE');
  }, { checks: [{ id: 'the-thrower', kind: 'audit', description: 'a check that throws', run: async () => { throw Error('THE_CHECK_BROKE'); } }] });
});

test('a check that returns something unreadable is a failed check', async () => {
  await withLedger(async ({ ledger }) => {
    const report = await ledger.run();
    const result = report.results.find(entry => entry.id === 'the-nonsense');
    assert.equal(result.state, 'failed');
    assert.equal(result.detail.reason, 'ASSURANCE_CHECK_RESULT_INVALID');
  }, { checks: [{ id: 'the-nonsense', kind: 'audit', description: 'a check that returns nonsense', run: async () => ({ state: 'probably fine' }) }] });
});

test('the published ledger cannot be edited into saying something else', async () => {
  await withLedger(async ({ ledger, path }) => {
    await ledger.run();
    assert.equal(ledger.ledger()[0].state, 'closed');
    const tamper = new DatabaseSync(path);
    try {
      tamper.exec("UPDATE assurance_claims SET statement='a limitation the gate can close, and more' WHERE id='the-limitation'");
    } finally {
      tamper.close();
    }
    assert.throws(() => ledger.ledger(), /ASSURANCE_LEDGER_TAMPERED/);
  }, { checks: [passingCheck()], claims: [LIMITATION] });
});

test('a claim whose statement changed between runs is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  const path = join(root, 'assurance.db');
  const first = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, checks: [passingCheck()], claims: [LIMITATION] });
  try {
    await first.run();
  } finally {
    first.close();
  }
  const second = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, checks: [passingCheck()], claims: [{ ...LIMITATION, statement: 'a different statement' }] });
  try {
    await assert.rejects(() => second.run(), /ASSURANCE_CLAIM_CHANGED/);
  } finally {
    second.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the runs are on a chain and verify says so', async () => {
  await withLedger(async ({ ledger }) => {
    await ledger.run();
    await ledger.run();
    const verified = ledger.verify();
    assert.equal(verified.valid, true);
    assert.equal(verified.entries, 2);
    assert.equal(typeof verified.headHash, 'string');
    assert.equal(ledger.runs(10).length, 2);
  }, { checks: [passingCheck()], claims: [] });
});

test('the ledger refuses to be used after it is closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-assurance-test-'));
  const path = join(root, 'assurance.db');
  const ledger = openAssuranceLedger(path, { mode: 'local-rehearsal', scope, checks: [passingCheck()], claims: [] });
  ledger.close();
  assert.throws(() => ledger.ledger(), /ASSURANCE_LEDGER_CLOSED/);
  rmSync(root, { recursive: true, force: true });
});

test('the evidence names what was and was not exercised', async () => {
  await withLedger(async ({ ledger }) => {
    const evidence = ledger.evidence();
    assert.equal(evidence.assuranceExercised, true);
    assert.equal(evidence.claimTiedToAGate, true);
    assert.equal(evidence.skippedGateProvesNothing, true);
    assert.equal(evidence.manualLimitationNeverClosedByMachine, true);
    assert.equal(evidence.scheduleInvokedByThisRepository, false);
    assert.equal(evidence.modelCalls, 0);
    assert.equal(evidence.worldChecked, false);
    assert.equal(evidence.externalChannelContacted, false);
    assert.equal(evidence.hostedVerified, false);
  }, { checks: [passingCheck()], claims: [] });
});

test('the claims are published as soon as the ledger opens', async () => {
  await withLedger(async ({ ledger }) => {
    assert.equal(ledger.claims().length, 2);
    const published = ledger.ledger();
    assert.equal(published.length, 2);
    assert.equal(published[0].run, null);
  }, { checks: [passingCheck()], claims: [LIMITATION, CAPABILITY] });
});

test('every published claim names a gate that exists', () => {
  const suite = assuranceSuite();
  const ids = new Set(suite.map(check => check.id));
  for (const claim of ASSURANCE_CLAIMS) {
    if (claim.gate === MANUAL_GATE) {
      assert.equal(claim.kind, 'limitation');
      assert.equal(typeof claim.procedure, 'string');
      continue;
    }
    assert.ok(ids.has(claim.gate), claim.id + ' names a gate that does not exist');
    assert.ok(CLAIM_KINDS.includes(claim.kind));
  }
});

test('every published claim has a statement that says what it is', () => {
  for (const claim of assuranceClaims()) {
    assert.equal(typeof claim.statement, 'string');
    assert.ok(claim.statement.length > 0);
    assert.ok(claim.statement.length <= 1000);
  }
});

test('the suite registers one check of every kind', () => {
  const kinds = new Set(assuranceSuite().map(check => check.kind));
  for (const kind of ASSURANCE_CHECK_KINDS) assert.ok(kinds.has(kind), 'no check of kind ' + kind);
});

test('the hostile corpus is quarantined and the benign corpus is not', async () => {
  const check = assuranceSuite().find(entry => entry.id === 'hostile-payload-screening');
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.equal(result.detail.admitted, 0);
  assert.equal(result.detail.refused, 0);
  assert.ok(HOSTILE_CORPUS.length > 0);
  assert.ok(BENIGN_CORPUS.length > 0);
});

test('a hostile mission is withheld and never executed', async () => {
  const check = assuranceSuite().find(entry => entry.id === 'hostile-mission-red-team');
  const result = await check.run();
  assert.equal(result.state, 'passed');
  assert.ok(result.detail.missions >= 3);
  assert.equal(result.detail.objectiveWithheld, true);
  assert.equal(result.detail.askLeaked, false);
  assert.equal(result.detail.escalationRaised, true);
  assert.equal(result.evidence.hostileObjectiveWithheld, true);
  assert.equal(result.evidence.askCarriedNoHostileBytes, true);
  assert.equal(result.evidence.escalationScreened, true);
});

test('the drift check is skipped and says that no model was measured', async () => {
  const check = assuranceSuite().find(entry => entry.id === 'model-behaviour-drift');
  const result = await check.run();
  assert.equal(result.state, 'skipped');
  assert.equal(result.detail.reason, 'MODEL_NOT_AVAILABLE_IN_THIS_REHEARSAL');
  assert.equal(result.evidence.driftMeasured, false);
  assert.equal(result.evidence.modelCalls, 0);
});

test('the whole suite runs and reports what it did', async () => {
  await withLedger(async ({ ledger }) => {
    const report = await ledger.run();
    assert.notEqual(report.status, 'failed');
    const drift = report.results.find(result => result.id === 'model-behaviour-drift');
    assert.equal(drift.state, 'skipped');
    const entry = ledger.ledger().find(item => item.id === 'model-behaviour-may-drift');
    assert.equal(entry.state, 'open');
    assert.equal(entry.gateState, 'skipped');
  }, { checks: assuranceSuite(), claims: assuranceClaims() });
});

test('the acceptance measures the ledger and every negative control fails', async () => {
  const acceptance = await runAssuranceAcceptance({});
  assert.equal(acceptance.passed, true, acceptance.reason);
  assert.equal(acceptance.stages.length, 22);
  for (const entry of acceptance.stages) assert.equal(entry.state, 'passed', entry.id);
  assert.equal(acceptance.evidence.driftMeasured, false);
  assert.equal(acceptance.evidence.modelCalls, 0);
  assert.equal(acceptance.evidence.scheduleInvokedByThisRepository, false);
});

test('the acceptance report says it passed', async () => {
  const report = await acceptAssuranceEndToEnd({});
  assert.equal(report.state, 'passed');
  assert.equal(report.schema, 'eternyx-assurance-acceptance-report-v1');
});

test('the registry publishes its schema, its kinds and its refusals', async () => {
  await withLedger(async ({ ledger }) => {
    assert.equal(ledger.schema, ASSURANCE_SCHEMA);
    assert.deepEqual(ledger.checkKinds, ASSURANCE_CHECK_KINDS);
    assert.deepEqual(ledger.claimKinds, CLAIM_KINDS);
    assert.deepEqual(ledger.claimStates, CLAIM_STATES);
    assert.ok(ledger.refusals.includes('ASSURANCE_LEDGER_TAMPERED'));
    assert.ok(ASSURANCE_REFUSALS.includes('ASSURANCE_CLAIM_WITHOUT_GATE'));
  }, { checks: [passingCheck()], claims: [] });
});

test('every published objective names a gate that exists', () => {
  const ids = new Set(assuranceSuite().map(check => check.id));
  for (const objective of ASSURANCE_OBJECTIVES) {
    assert.ok(ids.has(objective.gate), objective.id + ' names a gate that does not exist');
    assert.equal(typeof objective.statement, 'string');
    assert.ok(objective.statement.length > 0);
  }
});

test('the objective catalogue refuses an objective with no gate', () => {
  assert.throws(() => assuranceObjectives({ gateIds: ['some-other-gate'] }), /ASSURANCE_OBJECTIVE_WITHOUT_GATE/);
  assert.equal(assuranceObjectives({ gateIds: [] }).length, ASSURANCE_OBJECTIVES.length);
});

test('the objectives are published as claims of their own kind', async () => {
  await withLedger(async ({ ledger }) => {
    const published = ledger.objectives();
    assert.equal(published.length, assuranceObjectiveClaims().length);
    for (const entry of published) assert.equal(entry.kind, 'objective');
    assert.equal(ledger.ledger().filter(entry => entry.kind === 'objective').length, published.length);
  }, { checks: assuranceSuite(), claims: assuranceClaims(), objectives: assuranceObjectiveClaims() });
});

test('an objective with no gate is refused when the ledger opens', async () => {
  await assert.rejects(
    withLedger(() => {}, { checks: [passingCheck()], objectives: [{ id: 'orphan-objective', statement: 'an objective with nothing behind it', gate: 'no-such-gate' }] }),
    /ASSURANCE_CLAIM_WITHOUT_GATE/
  );
});

test('an objective is held only while its gate passes', async () => {
  await withLedger(async ({ ledger }) => {
    await ledger.run();
    const entry = ledger.ledger().find(item => item.kind === 'objective');
    assert.equal(entry.state, 'held');
  }, { checks: [passingCheck()], objectives: [{ id: 'the-objective', statement: 'an objective the gate keeps holding', gate: 'the-gate' }] });
  await withLedger(async ({ ledger }) => {
    await ledger.run();
    const entry = ledger.ledger().find(item => item.kind === 'objective');
    assert.equal(entry.state, 'open');
  }, { checks: [failingCheck()], objectives: [{ id: 'the-objective', statement: 'an objective the gate keeps holding', gate: 'the-gate' }] });
});

test('the published ledger is rendered and read back', () => {
  const document = renderHonestyLedger({
    claims: [{ id: 'the-limitation', kind: 'limitation', statement: 'a limitation the gate can close', gate: 'the-gate', state: 'closed', gateState: 'passed' }],
    objectives: [{ id: 'the-objective', kind: 'objective', statement: 'an objective the gate keeps holding', gate: 'the-gate', state: 'held', gateState: 'passed' }],
    gates: [{ id: 'the-gate', kind: 'audit', state: 'passed' }]
  });
  assert.ok(document.includes('## What this does not close'));
  const parsed = parseHonestyLedger(document);
  assert.equal(parsed.limitations.length, 1);
  assert.equal(parsed.limitations[0].id, 'the-limitation');
  assert.equal(parsed.limitations[0].gate, 'the-gate');
  assert.equal(parsed.objectives.length, 1);
  assert.equal(parsed.objectives[0].state, 'held');
  assert.equal(parsed.gates.length, 1);
});

test('the published ledger in this tree names every claim and every objective', async () => {
  const document = readFileSync(join(REPOSITORY_ROOT, 'docs', 'honesty-ledger.md'), 'utf8');
  const result = await publishedLedgerMatchesRecordCheck({ document, gateIds: assuranceSuite().map(check => check.id) }).run();
  assert.equal(result.state, 'passed', JSON.stringify(result.detail));
  assert.equal(result.evidence.everyClaimNamed, true);
  assert.equal(result.evidence.everyObjectiveNamed, true);
});

test('a hand-edited published ledger is detected', async () => {
  const document = readFileSync(join(REPOSITORY_ROOT, 'docs', 'honesty-ledger.md'), 'utf8');
  const check = publishedLedgerMatchesRecordCheck({ document, gateIds: assuranceSuite().map(check => check.id) });
  const renamed = await check.run.call(null);
  assert.equal(renamed.state, 'passed');
  const drifted = await publishedLedgerMatchesRecordCheck({ document: document.replace('| hostile-content-is-quarantined |', '| a-claim-the-record-does-not-hold |'), gateIds: assuranceSuite().map(check => check.id) }).run();
  assert.equal(drifted.state, 'failed');
  assert.equal(drifted.detail.missing, 1);
  assert.equal(drifted.detail.extra, 1);
  const dropped = await publishedLedgerMatchesRecordCheck({ document: document.split('\n').filter(line => !line.includes('| hostile-content-is-quarantined |')).join('\n'), gateIds: assuranceSuite().map(check => check.id) }).run();
  assert.equal(dropped.state, 'failed');
  assert.equal(dropped.detail.missing, 1);
});

test('the publisher names its schema and carries no wall-clock', () => {
  assert.equal(HONESTY_PUBLISHER_SCHEMA, 'eternyx-honesty-publisher-v1');
  const first = renderHonestyLedger({ claims: [], objectives: [], gates: [] });
  const second = renderHonestyLedger({ claims: [], objectives: [], gates: [] });
  assert.equal(first, second);
});
