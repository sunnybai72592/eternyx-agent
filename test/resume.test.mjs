import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMandateHost } from '../src/mandate-host.mjs';
import { openEscalationSurface } from '../src/escalation-surface.mjs';
import { runResumeAcceptance, acceptResumeEndToEnd } from '../src/resume-acceptance.mjs';
import { CONTINUOUS_LEVELS, MANDATE_BOUNDS } from '../src/autonomy-supervisor.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const scope = { actor: 'resume-operator', tenant: 'local' };
const OPERATOR_KEY = 'operator-key-for-the-resume-test-000001';

async function withHost(fn, { hostId = 'host-a', root = null } = {}) {
  const dir = root ?? mkdtempSync(join(tmpdir(), 'eternyx-resume-test-'));
  const host = openMandateHost({
    supervisorPath: join(dir, 'supervisor.db'),
    ledgerPath: join(dir, 'ledger.db'),
    escalationPath: join(dir, 'escalation.db'),
    scope,
    hostId,
    clock: () => 1700000000000,
    transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: 1700000000000, contacted: false }) }
  });
  try { return await fn(host, dir); }
  finally { host.close(); if (!root) rmSync(dir, { recursive: true, force: true }); }
}

function fixture(items) {
  return {
    scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
    source: { ready: () => items },
    executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
  };
}

async function suspendedHost(host, { mandateId = 'mandate-a', tool = 'writer', uncertain = false } = {}) {
  const installed = host.supervisor.install({
    mandate: {
      mandateId, objective: 'drain the queue', level: CONTINUOUS_LEVELS[0],
      authorizedTools: ['reader'], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
      productionAccess: false, externalTransactions: false
    },
    principal: { level: 5 }
  });
  host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const grant = host.acquire();
  let reserved = null;
  if (uncertain) {
    reserved = host.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: host.hostId, fence: grant.fence,
      kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
    });
    assert.equal(reserved.reserved, true);
  }
  const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool }]));
  assert.equal(result.suspended, true);
  return { installed, result, escalation: host.surface.list()[0], grant, reserved };
}

function resolveAsOperator(host, escalationId, { scope: s = scope } = {}) {
  const operator = openEscalationSurface(host.escalationPath, { mode: 'local-rehearsal', scope: s, clock: () => 1700000000000, operatorKey: OPERATOR_KEY });
  try {
    return operator.resolve({ id: escalationId, decision: 'release', by: 'operator-1', note: 'the cause was found', operatorKey: OPERATOR_KEY });
  } finally { operator.close(); }
}

test('a suspended mandate raises an escalation and is not active', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    assert.ok(escalation);
    assert.equal(host.supervisor.list().find(m => m.state === 'suspended').id, escalation.mandateId);
  });
});

test('a resume without a resolved escalation is refused', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /HOST_ESCALATION_NOT_RESOLVED/);
  });
});

test('a resume with a wrong operator key does not resolve the escalation', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    assert.throws(() => host.surface.resolve({ id: escalation.id, decision: 'release', by: 'x', note: 'n', operatorKey: 'guessed' }), /ESCALATION_OPERATOR_KEY/);
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /HOST_ESCALATION_NOT_RESOLVED/);
  });
});

test('a resolved escalation resumes the mandate under a new fence', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    const before = host.ledger.grants().map(g => g.fence);
    resolveAsOperator(host, escalation.id);
    const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
    assert.equal(resumed.state, 'active');
    assert.ok(!before.includes(resumed.fence), 'the fence must change');
    assert.equal(host.ledger.grants().filter(g => g.state === 'held').length, 1);
  });
});

test('a resume is refused while an uncertain action is unresolved', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host, { uncertain: true });
    resolveAsOperator(host, escalation.id);
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /HOST_UNCERTAIN_ACTION_UNRESOLVED/);
  });
});

test('a resume succeeds once the uncertain action is resolved', async () => {
  await withHost(async host => {
    const { escalation, reserved } = await suspendedHost(host, { uncertain: true });
    resolveAsOperator(host, escalation.id);
    host.ledger.resolveAction({ actionKey: reserved.action.actionKey, decision: 'abandoned', resolutionHash: sha('r') });
    const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
    assert.equal(resumed.state, 'active');
  });
});

test('a resume grants no new budget', async () => {
  await withHost(async host => {
    const { installed, escalation } = await suspendedHost(host);
    const before = host.supervisor.list().find(m => m.id === installed.id);
    resolveAsOperator(host, escalation.id);
    await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
    const after = host.supervisor.list().find(m => m.id === installed.id);
    assert.equal(after.maxCycles, before.maxCycles);
    assert.equal(after.maxExecutions, before.maxExecutions);
    assert.equal(after.expiresAt, before.expiresAt);
  });
});

test('the number of resumes is bounded', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    resolveAsOperator(host, escalation.id);
    for (let i = 0; i < MANDATE_BOUNDS.maxResumes; i++) {
      await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
      const out = await host.cycle(fixture([{ id: `item-${i}`, store: 's', reviewHash: sha('r1'), tool: 'writer' }]));
      assert.equal(out.suspended, true);
    }
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /MANDATE_RESUME_BUDGET_EXHAUSTED/);
  });
});

test('a resume needs the typed confirmation', async () => {
  await withHost(async host => {
    const { installed } = await suspendedHost(host);
    assert.throws(() => host.supervisor.resume({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'RESUME', reason: 'nope' }), /SUPERVISOR_APPROVAL_REQUIRED/);
  });
});

test('the resume is on the supervisor chain', async () => {
  await withHost(async host => {
    const { escalation } = await suspendedHost(host);
    resolveAsOperator(host, escalation.id);
    await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' });
    const verified = host.verify();
    assert.equal(verified.supervisor.valid, true);
    assert.equal(verified.ledger.valid, true);
    assert.equal(verified.escalation.valid, true);
    const kinds = host.supervisor.events().map(e => e.kind);
    assert.ok(kinds.includes('resumed'));
  });
});

test('the resume acceptance passes every stage', async () => {
  const report = await runResumeAcceptance();
  assert.equal(report.passed, true);
  assert.equal(report.stages.length, 11);
  assert.equal(report.stages.filter(s => s.state !== 'passed').length, 0);
});

test('the resume acceptance reports honestly', async () => {
  const report = await acceptResumeEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.evidence.modelCalls, 0);
  assert.equal(report.acceptance.evidence.externalChannelContacted, false);
  assert.equal(report.acceptance.evidence.networkPartitionExercised, false);
  assert.equal(report.acceptance.evidence.authenticatedHostIdentity, false);
});
