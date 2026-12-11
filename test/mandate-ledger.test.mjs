import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMandateLedger, deriveMandateActionKey, MANDATE_LEDGER_SCHEMA, MANDATE_ACTION_KINDS } from '../src/mandate-ledger.mjs';
import { runMandateLedgerAcceptance, acceptMandateLedgerEndToEnd } from '../src/mandate-ledger-acceptance.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const caller = { actor: 'ledger-operator', tenant: 'local' };

function withLedger(fn, { clock = () => 1700000000000, maxSlots = 2 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-ledger-test-'));
  const ledger = openMandateLedger(join(root, 'ledger.db'), { mode: 'local-rehearsal', scope: caller, clock, maxSlots });
  try { return fn(ledger); }
  finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
}

test('a locked ledger is refused rather than degraded', () => {
  assert.throws(() => openMandateLedger('/tmp/never-created-ledger.db', { mode: 'locked', scope: caller }), /LEDGER_LOCKED/);
});

test('an invalid scope is refused', () => {
  assert.throws(() => openMandateLedger('/tmp/never-created-ledger.db', { mode: 'local-rehearsal', scope: { actor: 'a' } }), /INVALID_LEDGER_SCOPE/);
  assert.throws(() => openMandateLedger('/tmp/never-created-ledger.db', { mode: 'local-rehearsal', scope: { actor: 'a', tenant: 'b', extra: 1 } }), /INVALID_LEDGER_SCOPE/);
});

test('the ledger declares its schema and an empty chain verifies', () => {
  withLedger(ledger => {
    assert.equal(ledger.schema, MANDATE_LEDGER_SCHEMA);
    const verified = ledger.verify();
    assert.equal(verified.valid, true);
    assert.equal(verified.entries, 0);
  });
});

test('two hosts register and both are visible', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.registerHost({ hostId: 'host-b' });
    assert.equal(ledger.hosts().length, 2);
    ledger.registerHost({ hostId: 'host-a' });
    assert.equal(ledger.hosts().length, 2);
    assert.throws(() => ledger.registerHost({ hostId: '' }), /INVALID_HOST_REQUEST/);
  });
});

test('a retired host cannot claim a slot', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.retireHost('host-a');
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    assert.throws(() => ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 }), /HOST_RETIRED/);
  });
});

test('a slot is held by one host at a time and the mandate bound is enforced', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.registerHost({ hostId: 'host-b' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 2, expiresAt: 1700000000000 + 3600000 });
    const first = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    const second = ledger.claim({ mandateId: 'm', hostId: 'host-b', ttlMs: 60000 });
    assert.notEqual(first.slot, second.slot);
    assert.throws(() => ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 }), /MANDATE_SLOTS_EXHAUSTED/);
  });
});

test('the same mandate id with a different manifest is a conflict', () => {
  withLedger(ledger => {
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    assert.throws(() => ledger.installMandate({ mandateId: 'm', manifestHash: sha('y'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 }), /MANDATE_CONFLICT/);
    assert.doesNotThrow(() => ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 }));
  });
});

test('an expired mandate cannot be claimed', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 - 1 });
    assert.throws(() => ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 }), /MANDATE_EXPIRED/);
  });
});

test('the fence increases on every acquisition and a stale fence is refused', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    const first = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    ledger.release({ mandateId: 'm', hostId: 'host-a', fence: first.fence });
    const again = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    assert.ok(again.fence > first.fence);
    assert.throws(() => ledger.renew({ mandateId: 'm', hostId: 'host-a', fence: first.fence, ttlMs: 60000 }), /FENCE_STALE/);
    assert.throws(() => ledger.release({ mandateId: 'm', hostId: 'host-a', fence: first.fence }), /FENCE_STALE/);
  });
});

test('an expired grant is reaped and its host is fenced out', () => {
  const clock = { t: 1700000000000 };
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    const grant = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    clock.t += 120000;
    assert.ok(ledger.reap().released >= 1);
    assert.throws(() => ledger.renew({ mandateId: 'm', hostId: 'host-a', fence: grant.fence, ttlMs: 60000 }), /GRANT_DENIED|FENCE_STALE/);
  }, { clock: () => clock.t });
});

test('the same action cannot be reserved twice across hosts', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.registerHost({ hostId: 'host-b' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 2, expiresAt: 1700000000000 + 3600000 });
    const a = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    const b = ledger.claim({ mandateId: 'm', hostId: 'host-b', ttlMs: 60000 });
    const bodyHash = sha('body');
    const first = ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: a.fence, kind: 'external', target: '/pay', bodyHash });
    assert.equal(first.reserved, true);
    const duplicate = ledger.reserveAction({ mandateId: 'm', hostId: 'host-b', fence: b.fence, kind: 'external', target: '/pay', bodyHash });
    assert.equal(duplicate.reserved, false);
    assert.equal(duplicate.reason, 'DUPLICATE_ACTION');
    assert.equal(duplicate.action.hostId, 'host-a');
  });
});

test('the action key is derived from the mandate, the kind, the target and the body', () => {
  const bodyHash = sha('body');
  const key = deriveMandateActionKey({ mandateId: 'm', kind: 'external', target: '/pay', bodyHash });
  assert.equal(key, deriveMandateActionKey({ mandateId: 'm', kind: 'external', target: '/pay', bodyHash }));
  assert.notEqual(key, deriveMandateActionKey({ mandateId: 'm', kind: 'read', target: '/pay', bodyHash }));
  assert.notEqual(key, deriveMandateActionKey({ mandateId: 'm2', kind: 'external', target: '/pay', bodyHash }));
  assert.notEqual(key, deriveMandateActionKey({ mandateId: 'm', kind: 'external', target: '/pay', bodyHash: sha('other') }));
});

test('an action that was never settled is not run again and a human resolves it', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    const grant = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    const reserved = ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: grant.fence, kind: 'write', target: '/x', bodyHash: sha('b') });
    const again = ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: grant.fence, kind: 'write', target: '/x', bodyHash: sha('b') });
    assert.equal(again.reserved, false);
    const resolved = ledger.resolveAction({ actionKey: reserved.action.actionKey, decision: 'abandoned', resolutionHash: sha('human') });
    assert.equal(resolved.state, 'abandoned');
    assert.throws(() => ledger.resolveAction({ actionKey: reserved.action.actionKey, decision: 'abandoned', resolutionHash: sha('human') }), /ACTION_NOT_RESERVED/);
  });
});

test('an action may only be settled by the host that reserved it', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.registerHost({ hostId: 'host-b' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 2, expiresAt: 1700000000000 + 3600000 });
    const a = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    const b = ledger.claim({ mandateId: 'm', hostId: 'host-b', ttlMs: 60000 });
    const reserved = ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: a.fence, kind: 'write', target: '/x', bodyHash: sha('b') });
    assert.throws(() => ledger.settleAction({ actionKey: reserved.action.actionKey, hostId: 'host-b', fence: b.fence, resultHash: sha('r') }), /ACTION_DENIED/);
    const settled = ledger.settleAction({ actionKey: reserved.action.actionKey, hostId: 'host-a', fence: a.fence, resultHash: sha('r') });
    assert.equal(settled.state, 'settled');
  });
});

test('the action kinds are the four that a mandate may reserve', () => {
  assert.deepEqual([...MANDATE_ACTION_KINDS], ['read', 'write', 'execute', 'external']);
});

test('an unknown action kind is refused', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    const grant = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    assert.throws(() => ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: grant.fence, kind: 'delete', target: '/x', bodyHash: sha('b') }), /INVALID_ACTION_REQUEST/);
  });
});

test('the event chain verifies after the contention', () => {
  withLedger(ledger => {
    ledger.registerHost({ hostId: 'host-a' });
    ledger.installMandate({ mandateId: 'm', manifestHash: sha('x'), level: 5, maxSlots: 1, expiresAt: 1700000000000 + 3600000 });
    const grant = ledger.claim({ mandateId: 'm', hostId: 'host-a', ttlMs: 60000 });
    ledger.reserveAction({ mandateId: 'm', hostId: 'host-a', fence: grant.fence, kind: 'read', target: '/x', bodyHash: sha('b') });
    const verified = ledger.verify();
    assert.equal(verified.valid, true);
    assert.ok(verified.entries > 0);
    const kinds = ledger.events(50).map(e => e.kind);
    assert.ok(kinds.includes('host.registered'));
    assert.ok(kinds.includes('mandate.installed'));
    assert.ok(kinds.includes('grant.acquired'));
    assert.ok(kinds.includes('action.reserved'));
  });
});

test('the acceptance reports every stage as passed and names what it did not exercise', async () => {
  const report = await acceptMandateLedgerEndToEnd();
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.length, 11);
  for (const stage of report.acceptance.stages) assert.equal(stage.state, 'passed', JSON.stringify(stage));
  assert.equal(report.acceptance.evidence.crossHostArbitrationExercised, true);
  assert.equal(report.acceptance.evidence.networkPartitionExercised, false);
  assert.equal(report.acceptance.evidence.authenticatedHostIdentity, false);
  assert.equal(report.acceptance.evidence.hostedVerified, false);
  assert.equal(report.acceptance.evidence.modelCalls, 0);
});
