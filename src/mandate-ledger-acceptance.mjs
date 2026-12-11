// The shared mandate ledger acceptance.
//
// The ledger arbitrates between hosts, so the suite is adversarial about the
// two things that go wrong when two hosts contend: both of them run the same
// work, and a host that was paused past its grant comes back and runs it
// again.
//
// Every stage is a measurement of the ledger's behaviour under contention,
// not a restatement of a policy. Two hosts are simulated by two callers of
// the same ledger, because the ledger is what both of them consult.
//
// What this does not close: the ledger is one file on one host, so the two
// "hosts" here are two callers on one machine and a network partition is
// not exercised. The host identity is a label the caller supplies and is not
// an authenticated principal. The ledger arbitrates mandates and it does not
// run the work: it says who may run a mandate, not whether the holder would
// honour the mandate's bounds.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openMandateLedger, deriveMandateActionKey, MANDATE_LEDGER_SCHEMA } from './mandate-ledger.mjs';

export const MANDATE_LEDGER_ACCEPTANCE_SCHEMA = 'eternyx-mandate-ledger-acceptance-v1';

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

// Run a call that is expected to be refused, and return the refusal.
function refused(fn) {
  try { fn(); } catch (error) { return error.message; }
  return null;
}

export async function runMandateLedgerAcceptance({ dir = null, scope = { actor: 'ledger-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-ledger-'));
  const path = join(root, 'mandate-ledger.db');
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const manifestHash = sha('mandate-manifest');
  const state = {};

  const ledger = openMandateLedger(path, { mode: 'local-rehearsal', scope, clock: now, maxSlots: 2 });

  try {
    // 1. The ledger declares what it is and refuses a locked mode.
    stages.push(await stage('the-ledger-is-declared-and-locked-by-default', async () => {
      const locked = refused(() => openMandateLedger(path, { mode: 'locked', scope }));
      if (locked !== 'LEDGER_LOCKED') deny('LEDGER_LOCKED_NOT_REFUSED');
      if (ledger.schema !== MANDATE_LEDGER_SCHEMA) deny('LEDGER_SCHEMA_MISMATCH');
      const verified = ledger.verify();
      if (!verified.valid) deny('LEDGER_CHAIN_INVALID');
      return { schema: ledger.schema, chainEntries: verified.entries };
    }));

    // 2. Two hosts register and are both visible.
    stages.push(await stage('two-hosts-register-in-the-shared-ledger', async () => {
      ledger.registerHost({ hostId: 'host-a' });
      ledger.registerHost({ hostId: 'host-b' });
      const hosts = ledger.hosts();
      if (hosts.length !== 2) deny('HOST_COUNT_MISMATCH');
      if (!hosts.every(h => h.state === 'registered')) deny('HOST_NOT_REGISTERED');
      return { hosts: hosts.map(h => h.hostId) };
    }));

    // 3. A mandate is installed and its slots are the mandate's own bound.
    stages.push(await stage('a-mandate-is-installed-with-a-fixed-number-of-slots', async () => {
      const mandate = ledger.installMandate({ mandateId: 'mandate-1', manifestHash, level: 5, maxSlots: 2, expiresAt: clock.t + 3600000 });
      if (mandate.maxSlots !== 2) deny('MANDATE_SLOTS_MISMATCH');
      if (mandate.manifestHash !== manifestHash) deny('MANDATE_MANIFEST_MISMATCH');
      // The same mandate id with a different manifest is a conflict, not a
      // second mandate.
      const conflict = refused(() => ledger.installMandate({ mandateId: 'mandate-1', manifestHash: sha('other'), level: 5, maxSlots: 2, expiresAt: clock.t + 3600000 }));
      if (conflict !== 'MANDATE_CONFLICT') deny('MANDATE_CONFLICT_NOT_REFUSED');
      return { mandateId: mandate.mandateId, maxSlots: mandate.maxSlots };
    }));

    // 4. A slot is exclusive: two hosts cannot hold the same slot.
    stages.push(await stage('a-slot-is-held-by-one-host-at-a-time', async () => {
      const first = ledger.claim({ mandateId: 'mandate-1', hostId: 'host-a', ttlMs: 60000 });
      if (first.slot !== 0) deny('SLOT_ALLOCATION_UNEXPECTED');
      const second = ledger.claim({ mandateId: 'mandate-1', hostId: 'host-b', ttlMs: 60000 });
      if (second.slot !== 1) deny('SECOND_SLOT_NOT_ALLOCATED');
      // The mandate allows two slots, so a third claim is refused rather
      // than silently exceeding the mandate's bound.
      const exhausted = refused(() => ledger.claim({ mandateId: 'mandate-1', hostId: 'host-a', ttlMs: 60000 }));
      if (exhausted !== 'MANDATE_SLOTS_EXHAUSTED') deny('SLOT_BOUND_NOT_ENFORCED');
      state.first = first;
      state.second = second;
      return { slotA: first.slot, slotB: second.slot, fences: [first.fence, second.fence] };
    }));

    // 5. The fence increases on every acquisition.
    stages.push(await stage('the-fence-increases-on-every-acquisition', async () => {
      const before = ledger.grants('mandate-1').map(g => g.fence);
      ledger.release({ mandateId: 'mandate-1', hostId: 'host-a', fence: state.first.fence });
      const again = ledger.claim({ mandateId: 'mandate-1', hostId: 'host-a', ttlMs: 60000 });
      if (again.fence <= Math.max(...before)) deny('FENCE_NOT_MONOTONIC');
      state.again = again;
      return { before, after: again.fence };
    }));

    // 6. A host that was paused past its grant is fenced out.
    stages.push(await stage('a-host-that-was-paused-past-its-grant-is-fenced-out', async () => {
      const stale = state.again;
      clock.t += 120000;
      const reaped = ledger.reap();
      if (reaped.released < 1) deny('GRANT_NOT_REAPED');
      const taken = ledger.claim({ mandateId: 'mandate-1', hostId: 'host-b', ttlMs: 60000 });
      if (taken.fence <= stale.fence) deny('TAKEOVER_FENCE_NOT_HIGHER');
      // The paused host comes back with its old fence and is refused.
      const refusals = [];
      // It takes a slot again, with a new fence, and it still cannot use the
      // fence it had before.
      const reclaimed = ledger.claim({ mandateId: 'mandate-1', hostId: 'host-a', ttlMs: 60000 });
      if (reclaimed.fence <= stale.fence) deny('RECLAIM_FENCE_NOT_HIGHER');
      const renewRefusal = refused(() => ledger.renew({ mandateId: 'mandate-1', hostId: 'host-a', fence: stale.fence, ttlMs: 60000 }));
      if (renewRefusal) refusals.push(renewRefusal);
      const releaseRefusal = refused(() => ledger.release({ mandateId: 'mandate-1', hostId: 'host-a', fence: stale.fence }));
      if (releaseRefusal) refusals.push(releaseRefusal);
      const reserveRefusal = refused(() => ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-a', fence: stale.fence, kind: 'write', target: '/x', bodyHash: sha('b') }));
      if (reserveRefusal) refusals.push(reserveRefusal);
      if (!refusals.includes('FENCE_STALE') && !refusals.includes('GRANT_DENIED')) deny('STALE_FENCE_NOT_REFUSED');
      state.taken = taken;
      state.reclaimed = reclaimed;
      return { staleFence: stale.fence, takeoverFence: taken.fence, reclaimFence: reclaimed.fence, refusals: [...new Set(refusals)].sort() };
    }));

    // 7. Duplicate-action prevention across hosts.
    stages.push(await stage('two-hosts-cannot-both-do-the-same-action', async () => {
      const grant = state.taken;
      const bodyHash = sha('same-body');
      const first = ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-b', fence: grant.fence, kind: 'external', target: '/pay', bodyHash });
      if (first.reserved !== true) deny('ACTION_NOT_RESERVED');
      // The same action from a different host is refused, and the refusal
      // names the reservation that holds it.
      const other = state.reclaimed;
      const duplicate = ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-a', fence: other.fence, kind: 'external', target: '/pay', bodyHash });
      if (duplicate.reserved !== false || duplicate.reason !== 'DUPLICATE_ACTION') deny('DUPLICATE_ACTION_NOT_REFUSED');
      if (duplicate.action.hostId !== 'host-b') deny('DUPLICATE_HOLDER_MISREPORTED');
      // The key is derived, not supplied: a different body is a different
      // action and is allowed.
      const different = ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-b', fence: grant.fence, kind: 'external', target: '/pay', bodyHash: sha('other-body') });
      if (different.reserved !== true) deny('DISTINCT_ACTION_REFUSED');
      if (first.action.actionKey !== deriveMandateActionKey({ mandateId: 'mandate-1', kind: 'external', target: '/pay', bodyHash })) deny('ACTION_KEY_NOT_DERIVED');
      state.actionKey = first.action.actionKey;
      state.grant = grant;
      return { actionKey: first.action.actionKey, duplicateRefused: true };
    }));

    // 8. An ambiguous action is never retried.
    stages.push(await stage('an-action-that-was-never-settled-is-never-run-again', async () => {
      const again = ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-b', fence: state.grant.fence, kind: 'external', target: '/pay', bodyHash: sha('same-body') });
      if (again.reserved !== false || again.reason !== 'DUPLICATE_ACTION') deny('AMBIGUOUS_ACTION_RETRIED');
      // A human resolves it, and the resolution is recorded.
      const resolved = ledger.resolveAction({ actionKey: state.actionKey, decision: 'abandoned', resolutionHash: sha('human-decision') });
      if (resolved.state !== 'abandoned') deny('ACTION_NOT_RESOLVED');
      return { actionKey: state.actionKey, state: resolved.state };
    }));

    // 9. The refusals.
    stages.push(await stage('the-ledger-refuses-what-it-must', async () => {
      const refusals = [];
      const attempt = fn => { const message = refused(fn); if (message) refusals.push(message); };
      attempt(() => ledger.claim({ mandateId: 'unknown', hostId: 'host-a', ttlMs: 60000 }));
      attempt(() => ledger.claim({ mandateId: 'mandate-1', hostId: 'unknown-host', ttlMs: 60000 }));
      attempt(() => ledger.installMandate({ mandateId: 'm2', manifestHash: 'not-a-hash', level: 5, maxSlots: 1, expiresAt: clock.t + 1000 }));
      attempt(() => ledger.installMandate({ mandateId: 'm2', manifestHash: sha('x'), level: 3, maxSlots: 1, expiresAt: clock.t + 1000 }));
      attempt(() => ledger.reserveAction({ mandateId: 'mandate-1', hostId: 'host-a', fence: 1, kind: 'unknown-kind', target: '/x', bodyHash: sha('b') }));
      attempt(() => ledger.settleAction({ actionKey: sha('nope'), hostId: 'host-a', fence: 1, resultHash: sha('r') }));
      for (const code of ['MANDATE_UNKNOWN', 'HOST_UNKNOWN', 'INVALID_MANDATE_REQUEST', 'INVALID_ACTION_REQUEST', 'ACTION_UNKNOWN']) {
        if (!refusals.includes(code)) deny('REFUSAL_MISSING:' + code);
      }
      return { refusals: [...new Set(refusals)].sort() };
    }));

    // 10. The chain still verifies after all of that.
    stages.push(await stage('the-ledger-chain-verifies-after-the-contention', async () => {
      const verified = ledger.verify();
      if (!verified.valid) deny('LEDGER_CHAIN_INVALID:' + verified.reason);
      const kinds = ledger.events(500).map(e => e.kind);
      for (const kind of ['host.registered', 'mandate.installed', 'grant.acquired', 'grant.expired', 'action.reserved', 'action.duplicate', 'action.resolved']) {
        if (!kinds.includes(kind)) deny('EVENT_MISSING:' + kind);
      }
      return { entries: verified.entries, eventKinds: [...new Set(kinds)].sort() };
    }));

    // 11. What was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', () => ({
      crossHostArbitrationExercised: true,
      networkPartitionExercised: false,
      authenticatedHostIdentity: false,
      hostedVerified: false,
      modelCalls: 0,
      externalActions: false
    })));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: MANDATE_LEDGER_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        crossHostArbitrationExercised: true,
        networkPartitionExercised: false,
        authenticatedHostIdentity: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  } finally {
    ledger.close();
    if (!dir) { try { rmSync(root, { recursive: true, force: true }); } catch { /* the rehearsal directory is temporary */ } }
  }
}

// The operator-facing entry point.
export async function acceptMandateLedgerEndToEnd({ keep = false } = {}) {
  const acceptance = await runMandateLedgerAcceptance({});
  return {
    schema: 'eternyx-mandate-ledger-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    crossHostArbitrationExercised: acceptance.evidence.crossHostArbitrationExercised
  };
}
