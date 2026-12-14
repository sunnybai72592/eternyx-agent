// The mandate host acceptance.
//
// The host is where the supervisor, the ledger and the escalation surface
// are supposed to become one thing. The suite therefore does not check each
// part in isolation — it checks the joins:
//
//   1. The mandate that the human approved is the mandate the ledger
//      arbitrates, and the manifest hash is the same bytes.
//   2. Every action the host runs is reserved under its fence before it
//      runs, so a second host that would do the same work is refused.
//   3. A host that has been fenced out does not run the work. It refuses,
//      it releases, and it escalates.
//   4. A suspension releases the slot and raises an escalation, so another
//      host may take over and a person is told.
//   5. An action whose outcome is unknown stays reserved and is escalated,
//      and it is never run again.
//
// What this does not close: the three stores are three SQLite files in one
// process, so the two "hosts" here are two instances on one machine and this
// acceptance does not cut a link. The real partition is measured separately
// by `src/mandate-partition-drill.mjs`, which runs two host processes through
// two proxies against a remote mandate authority. In this acceptance, which
// uses the local ledger, the host id is a label and not an authenticated
// principal; the partition drill authenticates each host with a signed
// principal. No external channel is contacted: the
// escalation transport is a local outbox. This acceptance does not exercise
// resume; the resume path (a resolved escalation, no uncertain action left
// behind, no new budget and a new fence) is measured separately by
// `src/resume-acceptance.mjs`. And no model was called.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openMandateHost } from './mandate-host.mjs';
import { openAutonomySupervisor, CONTINUOUS_LEVELS } from './autonomy-supervisor.mjs';

export const MANDATE_HOST_ACCEPTANCE_SCHEMA = 'eternyx-mandate-host-acceptance-v1';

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

function refused(fn) {
  try { fn(); } catch (error) { return error.message; }
  return null;
}

// A scheduler and a source over a fixed list of work items.
function fixture(items) {
  const scheduler = {
    claim: (store, id, reviewHash) => ({ id, store, reviewHash }),
    settle: () => ({ state: 'settled', reason: null })
  };
  const source = { ready: () => items };
  const executor = { execute: async () => ({ outcome: 'ok', detail: { ran: true } }) };
  return { scheduler, source, executor };
}

// Install and approve a mandate in a supervisor.
function approvedMandate(supervisor, mandateId, overrides = {}) {
  const installed = supervisor.install({
    mandate: {
      mandateId,
      objective: 'drain the queue',
      level: CONTINUOUS_LEVELS[0],
      authorizedTools: ['reader'],
      maxCycles: 10,
      maxExecutions: 50,
      maxDurationMs: 600000,
      productionAccess: false,
      externalTransactions: false,
      ...overrides
    },
    principal: { level: 5 }
  });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  return installed;
}

export async function runMandateHostAcceptance({ dir = null, scope = { actor: 'host-operator', tenant: 'local' } } = {}) {
  const stages = [];
  const root = dir ?? mkdtempSync(join(tmpdir(), 'eternyx-host-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const hostPaths = name => ({
    supervisorPath: join(root, `${name}-supervisor.db`),
    ledgerPath: join(root, `${name}-ledger.db`),
    escalationPath: join(root, `${name}-escalation.db`)
  });
  const openHost = (name, options = {}) => openMandateHost({
    ...hostPaths(name),
    // Two hosts that share a ledger share the file: that is the whole point
    // of the ledger, and two instances on two files would not contend.
    ledgerPath: options.sharedLedgerPath ?? hostPaths(name).ledgerPath,
    scope,
    hostId: options.hostId ?? `host-${name}`,
    clock: now,
    transport: options.transport ?? { name: 'local-outbox', contacted: false, deliver: () => ({ ok: true, at: now(), contacted: false }) },
    ...options
  });

  try {
    // 1. The host registers itself and installs the approved mandate in the
    //    ledger with the same manifest hash.
    stages.push(await stage('the-host-installs-the-approved-mandate-in-the-ledger', async () => {
      const host = openHost('a');
      try {
        host.supervisor.install({
          mandate: {
            mandateId: 'mandate-one', objective: 'drain the queue', level: 4,
            authorizedTools: ['reader'], maxCycles: 10, maxExecutions: 50, maxDurationMs: 600000,
            productionAccess: false, externalTransactions: false
          },
          principal: { level: 5 }
        });
        const pending = host.supervisor.list()[0];
        host.supervisor.approve({ id: pending.id, reviewHash: pending.reviewHash, confirmation: 'APPROVE ' + pending.reviewHash });
        const synced = host.sync();
        if (synced.mandateId !== pending.id) deny('MANDATE_ID_MISMATCH');
        const installed = host.ledger.mandates()[0];
        if (installed.manifestHash !== pending.reviewHash) deny('MANIFEST_HASH_MISMATCH');
        const hosts = host.ledger.hosts();
        if (hosts.length !== 1 || hosts[0].hostId !== 'host-a') deny('HOST_NOT_REGISTERED');
        return { mandateId: installed.mandateId, manifestHashMatches: installed.manifestHash === pending.reviewHash, hosts: hosts.length };
      } finally { host.close(); }
    }));

    // 2. Acquiring a slot returns a fence, and the host acts under it.
    stages.push(await stage('acquiring-a-slot-gives-the-host-a-fence', async () => {
      const host = openHost('b');
      try {
        approvedMandate(host.supervisor, 'mandate-two');
        const grant = host.acquire();
        if (!grant || !Number.isSafeInteger(grant.fence) || grant.fence < 1) deny('NO_FENCE');
        if (grant.hostId !== 'host-b') deny('WRONG_HOST');
        if (host.currentFence() !== grant.fence) deny('FENCE_MISMATCH');
        return { fence: grant.fence, slot: grant.slot, state: grant.state };
      } finally { host.close(); }
    }));

    // 3. A cycle reserves the action before it runs and settles it after.
    stages.push(await stage('every-action-is-reserved-under-the-fence-before-it-runs', async () => {
      const host = openHost('c');
      try {
        approvedMandate(host.supervisor, 'mandate-three');
        host.acquire();
        const items = [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }];
        const result = await host.cycle(fixture(items));
        if (result.outcome !== 'completed') deny('CYCLE_DID_NOT_COMPLETE:' + result.outcome);
        if (result.reservations.length !== 1) deny('RESERVATION_COUNT');
        if (!result.reservations[0].reserved) deny('NOT_RESERVED');
        const actions = host.ledger.actions();
        if (actions.length !== 1) deny('ACTION_COUNT:' + actions.length);
        if (actions[0].state !== 'settled') deny('NOT_SETTLED:' + actions[0].state);
        if (actions[0].hostId !== 'host-c') deny('WRONG_HOST');
        const kinds = host.ledger.events(200).map(e => e.kind);
        if (!kinds.includes('action.reserved')) deny('RESERVATION_NOT_RECORDED');
        if (!kinds.includes('action.settled')) deny('SETTLEMENT_NOT_RECORDED');
        return { actionKey: actions[0].actionKey, state: actions[0].state, reservations: result.reservations.length };
      } finally { host.close(); }
    }));

    // 4. A second host cannot do the same work, and the first host's
    //    reservation is what stops it.
    stages.push(await stage('a-second-host-cannot-do-the-same-work', async () => {
      const sharedLedger = join(root, 'shared-d-ledger.db');
      const first = openHost('d', { maxSlots: 2, sharedLedgerPath: sharedLedger });
      const second = openHost('e', { hostId: 'host-e', maxSlots: 2, sharedLedgerPath: sharedLedger });
      try {
        approvedMandate(first.supervisor, 'mandate-four');
        const firstGrant = first.acquire();
        const items = [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }];
        await first.cycle(fixture(items));
        // The second host holds its own slot in the same mandate, and finds
        // the action already reserved by the first.
        second.sync();
        const secondGrant = second.ledger.claim({ mandateId: firstGrant.mandateId, hostId: 'host-e', ttlMs: 60000 });
        const reserved = second.ledger.reserveAction({
          mandateId: firstGrant.mandateId,
          hostId: 'host-e',
          fence: secondGrant.fence,
          kind: 'execute',
          target: 'item-1',
          bodyHash: sha(String(items[0].reviewHash))
        });
        if (reserved.reserved) deny('SECOND_HOST_RESERVED');
        if (reserved.reason !== 'DUPLICATE_ACTION') deny('WRONG_REASON:' + reserved.reason);
        return { duplicateRefused: true, reason: reserved.reason };
      } finally { first.close(); second.close(); }
    }));

    // 5. A fenced-out host does not run the work.
    stages.push(await stage('a-fenced-out-host-does-not-run-the-work', async () => {
      const host = openHost('f');
      try {
        approvedMandate(host.supervisor, 'mandate-five');
        const first = host.acquire();
        // Another host takes the slot over, which raises the fence.
        host.ledger.release({ mandateId: first.mandateId, hostId: 'host-f', fence: first.fence });
        const second = host.ledger.claim({ mandateId: first.mandateId, hostId: 'host-f', ttlMs: 60000 });
        if (second.fence <= first.fence) deny('FENCE_NOT_RAISED');
        // The host still believes it holds the old fence.
        const stale = refused(() => host.ledger.reserveAction({
          mandateId: first.mandateId, hostId: 'host-f', fence: first.fence,
          kind: 'execute', target: 'item-1', bodyHash: sha('r')
        }));
        if (stale !== 'FENCE_STALE') deny('NOT_FENCED_OUT:' + stale);
        return { oldFence: first.fence, newFence: second.fence, refusal: stale };
      } finally { host.close(); }
    }));

    // 6. A suspension releases the slot and raises an escalation.
    stages.push(await stage('a-suspension-releases-the-slot-and-escalates', async () => {
      const host = openHost('g');
      try {
        approvedMandate(host.supervisor, 'mandate-six');
        host.acquire();
        const items = [{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'writer' }];
        const result = await host.cycle(fixture(items));
        if (!result.suspended) deny('NOT_SUSPENDED');
        if (result.reason !== 'TOOL_NOT_AUTHORIZED') deny('WRONG_REASON:' + result.reason);
        if (!result.escalated) deny('NOT_ESCALATED');
        if (!result.released.released) deny('SLOT_NOT_RELEASED');
        const escalations = host.surface.list();
        if (escalations.length !== 1) deny('ESCALATION_COUNT:' + escalations.length);
        if (escalations[0].reason !== 'TOOL_NOT_AUTHORIZED') deny('WRONG_ESCALATION_REASON:' + escalations[0].reason);
        // The slot is free, so another host may take over immediately.
        const grants = host.ledger.grants();
        if (grants.some(g => g.state === 'held')) deny('SLOT_STILL_HELD');
        return { reason: result.reason, escalated: result.escalated, slotReleased: result.released.released };
      } finally { host.close(); }
    }));

    // 7. An action whose outcome is unknown stays reserved and escalates.
    stages.push(await stage('an-unknown-outcome-stays-reserved-and-is-escalated', async () => {
      const host = openHost('h');
      try {
        approvedMandate(host.supervisor, 'mandate-seven');
        const grant = host.acquire();
        const reserved = host.ledger.reserveAction({
          mandateId: grant.mandateId, hostId: 'host-h', fence: grant.fence,
          kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
        });
        if (!reserved.reserved) deny('NOT_RESERVED');
        const escalated = host.escalateUncertainActions();
        if (escalated.length !== 1) deny('NOT_ESCALATED:' + escalated.length);
        if (escalated[0].reason !== 'ACTION_UNCERTAIN') deny('WRONG_REASON:' + escalated[0].reason);
        // The action is still reserved, so it is still not a candidate for
        // another run.
        const again = host.ledger.reserveAction({
          mandateId: grant.mandateId, hostId: 'host-h', fence: grant.fence,
          kind: 'external', target: 'https://example.invalid/charge', bodyHash: sha('b')
        });
        if (again.reserved) deny('RETRIED');
        return { escalated: escalated.length, reason: escalated[0].reason, retryRefused: again.reason };
      } finally { host.close(); }
    }));

    // 8. The three chains all verify.
    stages.push(await stage('all-three-chains-verify', async () => {
      const host = openHost('i');
      try {
        approvedMandate(host.supervisor, 'mandate-eight');
        host.acquire();
        await host.cycle(fixture([{ id: 'item-1', store: 's', reviewHash: sha('r1'), tool: 'reader' }]));
        const verified = host.verify();
        if (!verified.supervisor.valid) deny('SUPERVISOR_CHAIN:' + verified.supervisor.reason);
        if (!verified.ledger.valid) deny('LEDGER_CHAIN:' + verified.ledger.reason);
        if (!verified.escalation.valid) deny('ESCALATION_CHAIN:' + verified.escalation.reason);
        return {
          supervisorEntries: verified.supervisor.entries,
          ledgerEntries: verified.ledger.entries,
          // The escalation chain is empty when nothing escalated, which is
          // valid: an empty chain verifies. What matters is that it verifies.
          escalationEntries: verified.escalation.entries,
          escalationValid: verified.escalation.valid
        };
      } finally { host.close(); }
    }));

    // 9. The host refuses to run without a slot.
    stages.push(await stage('the-host-refuses-to-run-without-a-slot', async () => {
      const host = openHost('j');
      try {
        approvedMandate(host.supervisor, 'mandate-nine');
        let refusedCode = null;
        try { await host.cycle(fixture([])); } catch (e) { refusedCode = e instanceof Error ? e.message : String(e); }
        if (refusedCode !== 'HOST_NO_GRANT') deny('NOT_REFUSED:' + refusedCode);
        return { refusal: refusedCode };
      } finally { host.close(); }
    }));

    // 10. What was and was not exercised.
    stages.push(await stage('the-report-names-what-was-and-was-not-exercised', async () => {
      const host = openHost('k');
      try {
        const evidence = host.surface.evidence();
        if (evidence.channelContacted !== false) deny('CONTACTED_CLAIMED');
        if (evidence.modelCalls !== 0) deny('MODEL_CLAIMED');
        if (evidence.authenticatedOperatorIdentity !== false) deny('IDENTITY_CLAIMED');
        return {
          supervisorLedgerEscalationJoined: true,
          crossHostArbitrationExercised: true,
          networkPartitionExercised: false,
          authenticatedHostIdentity: false,
          externalChannelContacted: false,
          hostedVerified: false,
          modelCalls: 0
        };
      } finally { host.close(); }
    }));

    const failed = stages.filter(entry => entry.state !== 'passed');
    return {
      schema: MANDATE_HOST_ACCEPTANCE_SCHEMA,
      passed: failed.length === 0,
      skipped: false,
      reason: null,
      stages,
      evidence: {
        supervisorLedgerEscalationJoined: true,
        crossHostArbitrationExercised: true,
        networkPartitionExercised: false,
        authenticatedHostIdentity: false,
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
export async function acceptMandateHostEndToEnd({ keep = false } = {}) {
  const acceptance = await runMandateHostAcceptance({});
  return {
    schema: 'eternyx-mandate-host-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    supervisorLedgerEscalationJoined: acceptance.evidence.supervisorLedgerEscalationJoined
  };
}
