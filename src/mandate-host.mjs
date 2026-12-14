import { createHash } from 'node:crypto';
import { openAutonomySupervisor } from './autonomy-supervisor.mjs';
import { openMandateLedger } from './mandate-ledger.mjs';
import { openMandateEscalationBridge } from './mandate-escalation.mjs';

// The mandate host.
//
// The supervisor, the ledger and the escalation surface were each built and
// each measured on its own, and they were not joined. The supervisor decides
// *whether* a mandate may run and *within what bounds*, but its truth is one
// SQLite file on one host, so two hosts running the same mandate each
// believe they own it. The ledger arbitrates *who* may run a mandate, but
// nothing was running the work through it, so the fences and the action
// keys were properties of a database rather than of a running system. And
// both of them suspend quietly, so a mandate that stopped left a record and
// no person.
//
// This module joins them into the thing that actually runs.
//
// The shape of the join:
//
//   1. One host, one identity. The host registers itself in the ledger and
//      every action it takes is bound to the slot it holds and the fence it
//      took with it.
//
//   2. A mandate is installed once, in both places, from the same manifest.
//      The ledger's manifest hash is the supervisor's review hash, so the
//      two records refer to the same approved bytes. The supervisor's UUID
//      is the ledger's mandate id, and the human-approved label inside the
//      mandate is the ledger's human-facing name.
//
//   3. A cycle is gated by the fence. Before any work item runs, the host
//      reserves an action in the ledger under its current fence. If the
//      fence is stale the host does not run the work: it is fenced out, it
//      releases the slot and it escalates. It never runs an action with a
//      fence the ledger has moved past.
//
//   4. A suspension is a release and an escalation. When the supervisor
//      suspends, the host releases its slot so another host can take over
//      immediately, and it raises the escalation, because a released slot
//      with nobody told is a mandate that silently stopped.
//
// The ledger is injectable. Opened from `ledgerPath`, it is a file beside
// the host; passed as `ledger`, it can be `src/mandate-authority-client.mjs`
// and the arbitration is an authority on another socket. The same host code
// then runs against either, and `src/mandate-partition-drill.mjs` runs two
// host processes through separate proxies and cuts one link for real.
//
// What this does not close: the supervisor and the escalation surface are
// still SQLite files, so a shared mandate across hosts means a shared
// supervisor store and not a replicated one; the mandate authority is one
// process on one machine, so "another host" is another process on loopback
// and not another machine; a host is a signed principal only when it is
// pointed at the authority with one, and the authority socket is plaintext
// with no TLS (the response is signed, but under a symmetric key shared with
// the hosts). No external channel is contacted: the
// escalation transport is a local outbox. Resume is gated on a resolved
// escalation and on nothing uncertain being left behind, but it trusts the
// operator key and the ledger to be the whole truth. And no model was called.
const deny = code => { throw Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
// The ledger may be local and synchronous or remote and asynchronous. The
// host keeps one code path: a value is either handed straight to `next`, or
// awaited and then handed to `next`. A local ledger never sees a Promise, so
// every existing caller keeps its synchronous result.
const chain = (value, next) => value !== null && typeof value === 'object' && typeof value.then === 'function' ? value.then(next) : next(value);

// The action kind a work item is reserved under. The ledger distinguishes
// read, write, execute and external; a supervisor work item names a tool,
// and a tool run is an execution. The kind is not guessed per tool: it is
// the kind of thing the host is doing, and a host that needs a finer
// distinction says so by using the ledger directly.
const WORK_ITEM_ACTION_KIND = 'execute';

export function openMandateHost({
  supervisorPath,
  ledgerPath,
  escalationPath,
  scope,
  hostId,
  clock = Date.now,
  maxSlots = 1,
  ttlMs = 60000,
  transport = null,
  ledger: injectedLedger = null
} = {}) {
  if (typeof hostId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(hostId)) deny('INVALID_HOST_ID');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 3600000) deny('INVALID_HOST_TTL');
  if (injectedLedger !== null && (typeof injectedLedger !== 'object' || typeof injectedLedger.claim !== 'function')) deny('INVALID_HOST_LEDGER');

  const supervisor = openAutonomySupervisor(supervisorPath, { mode: 'local-rehearsal', scope, clock });
  // A local ledger is owned and closed by the host. An injected one may be a
  // remote client or a ledger another component owns, so it is not closed
  // here.
  const ownsLedger = injectedLedger === null;
  const ledger = ownsLedger
    ? openMandateLedger(ledgerPath, { mode: 'local-rehearsal', scope, clock, maxSlots })
    : injectedLedger;
  const bridge = openMandateEscalationBridge(escalationPath, { mode: 'local-rehearsal', scope, clock, transport });
  const surface = bridge.surface;

  let grant = null;
  let installedMandateId = null;

  function currentFence() {
    if (!grant) deny('HOST_NO_GRANT');
    return grant.fence;
  }

  // Register this host and install the active mandate in the ledger.
  //
  // The installation is idempotent and the manifest hash is the supervisor's
  // review hash, so a second attempt with a different manifest is refused
  // with MANDATE_CONFLICT rather than silently replacing the first.
  function sync() {
    return chain(ledger.registerHost({ hostId }), () => {
      const active = supervisor.active();
      if (!active) return { hostId, mandateId: null, grant: null, state: 'no-active-mandate' };
      const install = () => chain(ledger.installMandate({
        mandateId: active.id,
        manifestHash: active.reviewHash,
        level: active.mandate.level,
        maxSlots,
        expiresAt: active.expiresAt
      }), installed => {
        installedMandateId = installed.mandateId;
        return { hostId, mandateId: installed.mandateId, grant, state: 'synced' };
      });
      if (installedMandateId !== null && installedMandateId !== active.id) {
        // A different mandate is now active. The old slot belongs to the old
        // mandate and is released rather than carried over.
        return chain(releaseSlot('MANDATE_REPLACED'), install);
      }
      return install();
    });
  }

  // Take a slot in the mandate. The fence that comes back is the only fence
  // this host may act under.
  function acquire() {
    const active = supervisor.active();
    if (!active) deny('HOST_NO_ACTIVE_MANDATE');
    // A host that has not registered cannot claim a slot. The registration is
    // idempotent and is done here rather than assumed, so a host that was
    // started fresh and asked to acquire does the right thing.
    return chain(ledger.registerHost({ hostId }), () => chain(ledger.installMandate({
      mandateId: active.id,
      manifestHash: active.reviewHash,
      level: active.mandate.level,
      maxSlots,
      expiresAt: active.expiresAt
    }), installed => {
      installedMandateId = installed.mandateId;
      return chain(ledger.claim({ mandateId: active.id, hostId, ttlMs }), claimed => {
        grant = claimed;
        return grant;
      });
    }));
  }

  function releaseSlot(reason) {
    if (!grant) return { released: false, reason: 'HOST_NO_GRANT' };
    const held = grant;
    return chain(ledger.release({ mandateId: held.mandateId, hostId, fence: held.fence }), released => {
      grant = null;
      return { released: true, reason, slot: released.slot, fence: released.fence };
    });
  }

  // Run one supervisor cycle with every action reserved in the ledger.
  //
  // The reservation happens before the work runs, so a second host that
  // would do the same work is refused with the same key. The settlement
  // happens after, so an action whose outcome is unknown stays reserved and
  // is never retried.
  async function cycle(request) {
    if (!request || typeof request !== 'object') deny('INVALID_HOST_CYCLE');
    const { scheduler, source, executor } = request;
    if (!scheduler || typeof scheduler.claim !== 'function' || typeof scheduler.settle !== 'function') deny('INVALID_HOST_CYCLE');
    if (!source || typeof source.ready !== 'function') deny('INVALID_HOST_CYCLE');
    if (!executor || typeof executor.execute !== 'function') deny('INVALID_HOST_CYCLE');
    const active = supervisor.active();
    if (!active) deny('HOST_NO_ACTIVE_MANDATE');
    if (!grant || grant.mandateId !== active.id) deny('HOST_NO_GRANT');

    const fence = grant.fence;
    const reservations = [];

    // The guarded executor. Every action is reserved under the current
    // fence before it runs.
    const guarded = {
      execute: async (claim, item) => {
        const actionKey = sha(['mandate-host-v1', active.id, item.id, item.reviewHash].join('\u0000'));
        const reserved = await ledger.reserveAction({
          mandateId: active.id,
          hostId,
          fence,
          kind: WORK_ITEM_ACTION_KIND,
          target: String(item.id).slice(0, 200),
          bodyHash: sha(String(item.reviewHash))
        });
        if (!reserved.reserved) {
          // The action is already reserved. It is not run again, and it is
          // not the host's to settle.
          reservations.push({ item: item.id, reserved: false, reason: reserved.reason, actionKey: reserved.action.actionKey });
          return { outcome: 'skipped', detail: { reason: reserved.reason, actionKey: reserved.action.actionKey } };
        }
        reservations.push({ item: item.id, reserved: true, reason: null, actionKey: reserved.action.actionKey });
        let outcome;
        try {
          outcome = await executor.execute(claim, item);
        } catch (e) {
          outcome = { outcome: 'interrupted', error: e instanceof Error ? e.message : 'EXECUTOR_FAILED' };
        }
        const resultHash = sha([outcome.outcome ?? 'unknown', JSON.stringify(outcome.detail ?? {})].join('\u0000'));
        try {
          await ledger.settleAction({ actionKey: reserved.action.actionKey, hostId, fence, resultHash });
        } catch (e) {
          // The settlement failed, so the action stays reserved and its
          // outcome is unknown. That is exactly the state the ledger is
          // designed to hold, and it is escalated rather than retried.
        }
        return outcome;
      }
    };

    let result;
    try {
      result = await supervisor.cycle({ scheduler, source, executor: guarded });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'CYCLE_FAILED';
      // A refused cycle is still a mandate that stopped. The reason is
      // mapped to an escalation when it is one the surface knows.
      const escalated = bridge.fromSupervisor({ mandateId: active.id, reason, subject: `the cycle was refused with ${reason}` });
      await releaseSlot('CYCLE_REFUSED');
      return {
        outcome: 'refused',
        reason,
        escalated: escalated.raised,
        escalationReason: escalated.reason,
        reservations
      };
    }

    if (result.suspended) {
      const escalated = bridge.fromSupervisor({ mandateId: active.id, reason: result.reason, subject: `the mandate suspended with ${result.reason}` });
      const released = await releaseSlot('MANDATE_SUSPENDED');
      return { ...result, escalated: escalated.raised, escalationReason: escalated.reason, released, reservations };
    }

    // The cycle is done. The slot is released so another host may take the
    // mandate over without waiting for a lease to expire.
    const released = await releaseSlot('CYCLE_COMPLETE');
    return { ...result, escalated: false, escalationReason: null, released, reservations };
  }

  // The actions the ledger is still holding open for this mandate. These are
  // the actions whose outcome is unknown, and they are escalated rather than
  // retried.
  function uncertainActions() {
    if (!installedMandateId) return [];
    return chain(ledger.actions(installedMandateId), actions => actions.filter(a => a.state === 'reserved'));
  }

  function escalateUncertainActions() {
    return chain(uncertainActions(), actions => {
      const escalated = [];
      for (const action of actions) {
        const result = bridge.fromLedgerAction(action);
        if (result.raised) escalated.push(result.escalation);
      }
      return escalated;
    });
  }

  // Resume a suspended mandate, safely.
  //
  // Three things must be true before a mandate goes back into unattended
  // operation, and the host is the only component that can see all three.
  //
  //   1. A human decided. The escalation for this mandate was resolved by
  //      a holder of the operator key. The host checks the resolved
  //      escalation and refuses to resume without one, so a mandate cannot
  //      be restarted by the machine that stopped it.
  //
  //   2. Nothing is left uncertain. If the ledger still holds a reserved
  //      action for this mandate, the outcome of that action is unknown,
  //      and resuming would run it again. The host refuses until the
  //      action has been resolved on the ledger.
  //
  //   3. The mandate still has room. The supervisor checks the cycles, the
  //      executions and the expiry, and a resume grants no new budget.
  //
  // The slot is then re-acquired, which takes a new fence. The host that
  // was fenced out cannot come back under the old fence, and the host that
  // resumes is a holder of a current one.
  async function resume(request) {
    if (!request || typeof request !== 'object') deny('INVALID_HOST_RESUME');
    const { escalationId, operatorKey, note } = request;
    if (typeof escalationId !== 'string' || escalationId.length === 0) deny('INVALID_HOST_RESUME');
    if (typeof operatorKey !== 'string' || operatorKey.length === 0) deny('INVALID_HOST_RESUME');
    if (typeof note !== 'string' || note.length === 0 || note.length > 1000) deny('INVALID_HOST_RESUME');
    const active = supervisor.active();
    const suspended = supervisor.list().find(m => m.state === 'suspended');
    const target = suspended ?? active;
    if (!target) deny('HOST_NO_MANDATE_TO_RESUME');
    // The escalation must have been resolved by a human. The surface refuses
    // the resolution without the operator key, so reaching this point means a
    // person decided.
    const escalation = surface.inspect(escalationId);
    if (escalation.state !== 'resolved') deny('HOST_ESCALATION_NOT_RESOLVED');
    if (escalation.mandateId !== target.id) deny('HOST_ESCALATION_MISMATCH');
    if (!surface.verify().valid) deny('HOST_ESCALATION_CHAIN_INVALID');
    // Nothing uncertain may be left behind.
    const uncertain = target.id ? await ledger.actions(target.id) : [];
    if (uncertain.filter(a => a.state === 'reserved').length > 0) deny('HOST_UNCERTAIN_ACTION_UNRESOLVED');
    const resumed = supervisor.resume({
      id: target.id,
      reviewHash: target.reviewHash,
      confirmation: 'RESUME ' + target.reviewHash,
      reason: note
    });
    // Take a fresh slot under a fresh fence. The installation is idempotent
    // and carries the same manifest hash, so a mandate that is already in
    // the ledger is not replaced by a different one.
    await ledger.installMandate({
      mandateId: target.id,
      manifestHash: target.reviewHash,
      level: target.mandate.level,
      maxSlots,
      expiresAt: target.expiresAt
    });
    grant = await ledger.claim({ mandateId: target.id, hostId, ttlMs });
    return { mandateId: target.id, state: resumed.state, fence: grant.fence, slot: grant.slot, resumedFromEscalation: escalationId };
  }

  // Observe what this mandate actually did.
  //
  // The expectation contract is checked against facts, and facts that the
  // caller writes are not facts — they are a report. This reads them from the
  // three stores that recorded them: the supervisor's cycle events for the
  // tools that ran and the cycles and executions they cost, the ledger for
  // the actions that were taken and whether they settled, and the escalation
  // surface for the reasons it asked. It returns the facts together with the
  // head digest and entry count of each of the three chains, so a settlement
  // can name the exact records it was read from.
  //
  // It reads. It does not judge, and it does not repair.
  function observeRun() {
    const active = supervisor.active();
    const mandateId = installedMandateId ?? active?.id ?? null;
    if (!mandateId) deny('HOST_NO_MANDATE_TO_OBSERVE');
    const manifest = supervisor.inspect(mandateId);
    const escalations = surface.list().filter(e => e.mandateId === mandateId);

    // The tools that ran, read from the supervisor's cycle events. The events
    // record the tool for each settled item, so the set is observed rather
    // than declared.
    const toolsUsed = [];
    for (const event of supervisor.events(1000)) {
      if (event.mandate_id !== mandateId) continue;
      const results = Array.isArray(event.detail?.results) ? event.detail.results : [];
      for (const item of results) {
        if (typeof item?.tool !== 'string') continue;
        if (!toolsUsed.includes(item.tool)) toolsUsed.push(item.tool);
      }
    }

    return chain(ledger.actions(mandateId), actions => chain(ledger.verify(), ledgerChain => {
      const externalActions = actions.filter(a => a.kind === 'external').length;
      const productionActions = actions.filter(a => a.kind === 'write').length;
      const actionsSettled = actions.every(a => a.state === 'settled' || a.state === 'abandoned');
      const escalationReasons = [...new Set(escalations.map(e => e.reason))];

      const supervisorChain = supervisor.verify();
      const escalationChain = surface.verify();

      return {
        facts: {
          toolsUsed,
          executions: manifest.executions,
          cycles: manifest.cyclesRun,
          durationMs: Math.max(0, clock() - manifest.installedAt),
          productionActions,
          externalActions,
          escalationReasons,
          actionsSettled,
          ended: manifest.state
        },
        evidence: {
          supervisor: { headHash: supervisorChain.headHash, entries: supervisorChain.entries },
          ledger: { headHash: ledgerChain.headHash, entries: ledgerChain.entries },
          escalation: { headHash: escalationChain.headHash, entries: escalationChain.entries }
        }
      };
    }));
  }

  function verify() {
    return chain(ledger.verify(), ledgerChain => ({
      supervisor: supervisor.verify(),
      ledger: ledgerChain,
      escalation: surface.verify()
    }));
  }

  function close() {
    try { supervisor.close(); } catch { /* the supervisor is closed with the host */ }
    if (ownsLedger) try { ledger.close(); } catch { /* the ledger is closed with the host */ }
    try { bridge.close(); } catch { /* the escalation surface is closed with the host */ }
  }

  return Object.freeze({
    hostId,
    scope,
    escalationPath,
    sync,
    acquire,
    releaseSlot,
    cycle,
    resume,
    observeRun,
    uncertainActions,
    escalateUncertainActions,
    verify,
    close,
    supervisor,
    ledger,
    surface,
    currentFence
  });
}
