import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMandateHost } from '../src/mandate-host.mjs';
import { openEscalationSurface } from '../src/escalation-surface.mjs';
import { runMandateHostAcceptance, acceptMandateHostEndToEnd } from '../src/mandate-host-acceptance.mjs';
import { CONTINUOUS_LEVELS } from '../src/autonomy-supervisor.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const scope = { actor: 'host-operator', tenant: 'local' };
const OPERATOR_KEY = 'operator-key-for-the-mandate-host-test-0001';

async function withHost(fn, { hostId = 'host-a', maxSlots = 1, sharedLedgerPath = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-host-test-'));
  const host = openMandateHost({
    supervisorPath: join(root, 'supervisor.db'),
    ledgerPath: sharedLedgerPath ?? join(root, 'ledger.db'),
    escalationPath: join(root, 'escalation.db'),
    scope,
    hostId,
    clock: () => 1700000000000,
    maxSlots,
    transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: 1700000000000, contacted: false }) }
  });
  try { return await fn(host, root); }
  finally { host.close(); rmSync(root, { recursive: true, force: true }); }
}

function approve(host, mandateId, tool = 'reader') {
  const installed = host.supervisor.install({
    mandate: {
      mandateId, objective: 'drain the queue', level: CONTINUOUS_LEVELS[0],
      authorizedTools: [tool], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
      productionAccess: false, externalTransactions: false
    },
    principal: { level: 5 }
  });
  host.supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  return installed;
}

function fixture(items) {
  return {
    scheduler: { claim: (store, id, reviewHash) => ({ id, store, reviewHash }), settle: () => ({ state: 'settled', reason: null }) },
    source: { ready: () => items },
    executor: { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) }
  };
}

test('a host with no active mandate refuses to acquire', async () => {
  await withHost(host => {
    assert.throws(() => host.acquire(), /HOST_NO_ACTIVE_MANDATE/);
  });
});

test('an invalid host id is refused', async () => {
  assert.throws(() => openMandateHost({
    supervisorPath: '/tmp/x.db', ledgerPath: '/tmp/y.db', escalationPath: '/tmp/z.db',
    scope, hostId: 'bad host id'
  }), /INVALID_HOST_ID/);
});

test('the host registers itself and installs the approved mandate in the ledger', async () => {
  await withHost(host => {
    const installed = approve(host, 'mandate-one');
    const synced = host.sync();
    assert.equal(synced.mandateId, installed.id);
    const mandates = host.ledger.mandates();
    assert.equal(mandates.length, 1);
    assert.equal(mandates[0].manifestHash, installed.reviewHash);
    assert.equal(host.ledger.hosts()[0].hostId, 'host-a');
  });
});

test('acquiring a slot returns a fence the host acts under', async () => {
  await withHost(host => {
    approve(host, 'mandate-two');
    const grant = host.acquire();
    assert.ok(Number.isSafeInteger(grant.fence));
    assert.ok(grant.fence >= 1);
    assert.equal(grant.hostId, 'host-a');
    assert.equal(host.currentFence(), grant.fence);
  });
});

test('every action is reserved under the fence before it runs and settled after', async () => {
  await withHost(async host => {
    approve(host, 'mandate-three');
    host.acquire();
    const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }]));
    assert.equal(result.outcome, 'completed');
    assert.equal(result.reservations.length, 1);
    assert.equal(result.reservations[0].reserved, true);
    const actions = host.ledger.actions();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].state, 'settled');
    const kinds = host.ledger.events(200).map(e => e.kind);
    assert.ok(kinds.includes('action.reserved'));
    assert.ok(kinds.includes('action.settled'));
  });
});

test('a second host holding its own slot cannot do the same work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-host-test-'));
  const sharedLedgerPath = join(root, 'ledger.db');
  const first = openMandateHost({
    supervisorPath: join(root, 'supervisor-a.db'), ledgerPath: sharedLedgerPath, escalationPath: join(root, 'escalation-a.db'),
    scope, hostId: 'host-a', clock: () => 1700000000000, maxSlots: 2,
    transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: 1700000000000, contacted: false }) }
  });
  const second = openMandateHost({
    supervisorPath: join(root, 'supervisor-b.db'), ledgerPath: sharedLedgerPath, escalationPath: join(root, 'escalation-b.db'),
    scope, hostId: 'host-b', clock: () => 1700000000000, maxSlots: 2,
    transport: { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: 1700000000000, contacted: false }) }
  });
  try {
    approve(first, 'mandate-four');
    const grant = first.acquire();
    await first.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }]));
    second.sync();
    const secondGrant = second.ledger.claim({ mandateId: grant.mandateId, hostId: 'host-b', ttlMs: 60000 });
    const reserved = second.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: 'host-b', fence: secondGrant.fence,
      kind: 'execute', target: 'item-1', bodyHash: sha(sha('r1'))
    });
    assert.equal(reserved.reserved, false);
    assert.equal(reserved.reason, 'DUPLICATE_ACTION');
  } finally { first.close(); second.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a host that has been fenced out is refused the action', async () => {
  await withHost(host => {
    approve(host, 'mandate-five');
    const first = host.acquire();
    host.ledger.release({ mandateId: first.mandateId, hostId: 'host-a', fence: first.fence });
    const second = host.ledger.claim({ mandateId: first.mandateId, hostId: 'host-a', ttlMs: 60000 });
    assert.ok(second.fence > first.fence);
    assert.throws(() => host.ledger.reserveAction({
      mandateId: first.mandateId, hostId: 'host-a', fence: first.fence,
      kind: 'execute', target: 'item-1', bodyHash: sha('r')
    }), /FENCE_STALE/);
  });
});

test('a suspension releases the slot and raises an escalation', async () => {
  await withHost(async host => {
    approve(host, 'mandate-six');
    host.acquire();
    const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'writer' }]));
    assert.equal(result.suspended, true);
    assert.equal(result.reason, 'TOOL_NOT_AUTHORIZED');
    assert.equal(result.escalated, true);
    assert.equal(result.released.released, true);
    const escalations = host.surface.list();
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0].reason, 'TOOL_NOT_AUTHORIZED');
    assert.equal(host.ledger.grants().some(g => g.state === 'held'), false);
  });
});

test('an action whose outcome is unknown stays reserved and is escalated', async () => {
  await withHost(host => {
    approve(host, 'mandate-seven');
    const grant = host.acquire();
    const reserved = host.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: 'host-a', fence: grant.fence,
      kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
    });
    assert.equal(reserved.reserved, true);
    const escalated = host.escalateUncertainActions();
    assert.equal(escalated.length, 1);
    assert.equal(escalated[0].reason, 'ACTION_UNCERTAIN');
    const again = host.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: 'host-a', fence: grant.fence,
      kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
    });
    assert.equal(again.reserved, false);
    assert.equal(again.reason, 'DUPLICATE_ACTION');
  });
});

test('the host refuses to run without a slot', async () => {
  await withHost(async host => {
    approve(host, 'mandate-eight');
    let refusal = null;
    try { await host.cycle(fixture([])); } catch (e) { refusal = e instanceof Error ? e.message : String(e); }
    assert.equal(refusal, 'HOST_NO_GRANT');
  });
});

// Suspend a mandate by running a tool it does not authorize, and return the
// escalation it raised.
async function suspendedEscalation(host) {
  approve(host, 'mandate-suspend');
  host.acquire();
  const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'writer' }]));
  assert.equal(result.suspended, true);
  return host.surface.list()[0];
}

// Resolve an escalation with the operator key through a second handle, which
// is the only handle that holds the key.
function resolveEscalation(host, escalationId) {
  const operator = openEscalationSurface(host.escalationPath, {
    mode: 'local-rehearsal', scope, clock: () => 1700000000000, operatorKey: OPERATOR_KEY
  });
  try {
    return operator.resolve({ id: escalationId, decision: 'release', by: 'operator-1', note: 'the cause was found', operatorKey: OPERATOR_KEY });
  } finally { operator.close(); }
}

test('a suspended mandate resumes only on a resolved escalation, under a new fence', async () => {
  await withHost(async host => {
    const escalation = await suspendedEscalation(host);
    // No human decision yet: the host refuses to restart the mandate.
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /HOST_ESCALATION_NOT_RESOLVED/);
    assert.equal(host.supervisor.list().find(m => m.state === 'suspended') !== undefined, true);
    resolveEscalation(host, escalation.id);
    const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'the cause was found' });
    assert.equal(resumed.state, 'active');
    assert.ok(Number.isSafeInteger(resumed.fence));
    assert.equal(host.currentFence(), resumed.fence);
    assert.equal(host.supervisor.active().id, resumed.mandateId);
  });
});

test('a resume with an uncertain action is refused until the action is resolved', async () => {
  await withHost(async host => {
    approve(host, 'mandate-uncertain');
    const grant = host.acquire();
    // An external action whose outcome is never known, left reserved.
    const reserved = host.ledger.reserveAction({
      mandateId: grant.mandateId, hostId: 'host-a', fence: grant.fence,
      kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
    });
    assert.equal(reserved.reserved, true);
    const result = await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'writer' }]));
    assert.equal(result.suspended, true);
    const escalation = host.surface.list()[0];
    resolveEscalation(host, escalation.id);
    await assert.rejects(() => host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'carry on' }), /HOST_UNCERTAIN_ACTION_UNRESOLVED/);
    // Once a human resolves the uncertain action, the resume succeeds.
    host.ledger.resolveAction({ actionKey: reserved.action.actionKey, decision: 'abandoned', resolutionHash: sha('resolved') });
    const resumed = await host.resume({ escalationId: escalation.id, operatorKey: OPERATOR_KEY, note: 'the action was abandoned' });
    assert.equal(resumed.state, 'active');
    assert.equal(host.ledger.actions(grant.mandateId).filter(a => a.state === 'reserved').length, 0);
  });
});

test('all three chains verify after a cycle', async () => {
  await withHost(async host => {
    approve(host, 'mandate-nine');
    host.acquire();
    await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }]));
    const verified = host.verify();
    assert.equal(verified.supervisor.valid, true);
    assert.equal(verified.ledger.valid, true);
    assert.equal(verified.escalation.valid, true);
  });
});

test('the acceptance reports ten passing stages and honest evidence', async () => {
  const acceptance = await runMandateHostAcceptance({});
  assert.equal(acceptance.passed, true);
  assert.equal(acceptance.stages.length, 10);
  assert.equal(acceptance.stages.filter(s => s.state !== 'passed').length, 0);
  assert.equal(acceptance.evidence.supervisorLedgerEscalationJoined, true);
  assert.equal(acceptance.evidence.networkPartitionExercised, false);
  assert.equal(acceptance.evidence.externalChannelContacted, false);
  assert.equal(acceptance.evidence.modelCalls, 0);
  const report = await acceptMandateHostEndToEnd({});
  assert.equal(report.state, 'passed');
});
