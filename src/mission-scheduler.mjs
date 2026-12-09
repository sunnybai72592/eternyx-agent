import {openDurableScheduler} from './durable-scheduler.mjs';

// One scheduler over five durable queues.
//
// Each queue keeps its own truth about what ran. This module is the only
// place that decides *which* queue gets the next slot and *when* a failed
// attempt may run again, so the policy cannot drift per queue.
//
// The rule that keeps this honest: the scheduler never widens authority. It
// admits work that a queue has already marked approved under an existing
// review, and it never converts a refusal into a retry.
const deny = (code) => { throw Error(code); };
const label = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

// Each queue exposes a different shape, so the scheduler talks to a small
// adapter contract instead of five bespoke code paths.
export function objectiveAdapter (kind, scope) {
  if (!label(kind)) deny('INVALID_SCHEDULER_ADAPTER');
  return {
    kind,
    scope,
    // Approved work, in the queue's own order.
    ready () {
      return scope.list()
        .filter((r) => r.state === 'approved' && (r.nextAttemptAt === null || r.nextAttemptAt === undefined))
        .map((r) => ({ id: r.id, priority: r.manifest.priority, reviewHash: r.reviewHash }));
    },
    claim (id) {
      return scope.claimNext(id);
    },
    execute (claim) {
      return scope.dispatchClaim(claim).then((done) => {
        if (!done || done.id !== claim.id) return { outcome: 'failed', error: 'DISPATCH_TRANSIENT' };
        if (done.state === 'completed') return { outcome: 'completed' };
        if (done.state === 'cancelled') return { outcome: 'failed', error: 'WORKER_CANCELLED' };
        return { outcome: 'failed', error: done.error || 'WORKER_TRANSIENT' };
      });
    }
  };
}

// A queue whose runs are executed by the queue itself, one at a time.
export function missionAdapter (kind, queue, { eventIds = () => [] } = {}) {
  if (!label(kind)) deny('INVALID_SCHEDULER_ADAPTER');
  return {
    kind,
    scope: null,
    ready () {
      return eventIds().map((id) => ({ id, priority: 0, reviewHash: null }));
    },
    claim (id) {
      return { id };
    },
    async execute (claim) {
      const record = await queue.execute({ eventId: claim.id });
      if (record?.state === 'completed') return { outcome: 'completed' };
      if (record?.state === 'failed') return { outcome: 'failed', error: 'WORKER_TRANSIENT' };
      return { outcome: 'failed', error: 'WORKER_TRANSIENT' };
    }
  };
}

// A queue that keeps its own durable approvals and executes an approved run
// on demand. The approval already exists, so the scheduler never asks for a
// new one; it only decides which queue gets the next slot.
export function approvedRunAdapter (kind, queue) {
  if (!label(kind)) deny('INVALID_SCHEDULER_ADAPTER');
  if (!queue || typeof queue.approved !== 'function' ||
      typeof queue.claimApproved !== 'function' || typeof queue.dispatchClaim !== 'function') {
    deny('INVALID_SCHEDULER_ADAPTER');
  }
  return {
    kind,
    scope: null,
    ready () {
      return queue.approved().map((r) => ({ id: r.eventId, priority: 0, reviewHash: r.reviewHash }));
    },
    claim (id) {
      return queue.claimApproved(id);
    },
    async execute (claim) {
      const record = await queue.dispatchClaim(claim);
      if (record?.state === 'completed') return { outcome: 'completed' };
      return { outcome: 'failed', error: record?.lastError || 'WORKER_TRANSIENT' };
    }
  };
}

// Drive the registered adapters until they are all empty or blocked.
//
// A work item is only claimed when the scheduler's ledger can hold a lease for
// it. The ledger's fence is what makes a stale worker harmless: it can neither
// renew nor settle a claim that has been taken over.
export async function runScheduler (scheduler, adapters, { maxRounds = 50, onEvent = null } = {}) {
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 1000) deny('INVALID_SCHEDULER_ROUNDS');
  const running = new Map();
  const results = [];
  for (let round = 0; round < maxRounds; round++) {
   let progressed = false;
   for (const adapter of adapters) {
    const ready = adapter.ready();
    for (const candidate of ready) {
     const key = `${adapter.kind}:${candidate.id}`;
     if (running.has(key)) continue;
     let claim;
     try { claim = scheduler.claim(adapter.kind, candidate.id); }
     catch (error) {
      // The ledger refused the claim: another worker holds it, it is not due
      // yet, or it was dead-lettered. None of those are scheduler failures.
      if (onEvent) onEvent({ kind: 'claim_refused', key, reason: error.message });
      continue;
     }
     if (!claim) continue;
     progressed = true;
     // The queue has its own durable claim. If the queue refuses it, the
     // work was never attempted, so the scheduler releases its own claim
     // instead of charging the attempt against the retry budget.
     let held;
     try { held = adapter.claim(candidate.id); }
     catch (error) {
      try { scheduler.release(claim); } catch { /* the ledger moved on */ }
      if (onEvent) onEvent({ kind: 'queue_claim_refused', key, reason: error.message });
      continue;
     }
     if (!held) {
      try { scheduler.release(claim); } catch { /* the ledger moved on */ }
      continue;
     }
     const work = adapter.execute(held)
      .then((outcome) => ({ key, claim, outcome }))
      .catch((error) => ({ key, claim, outcome: { outcome: 'failed', error: error?.message || 'WORKER_TRANSIENT' } }))
      .then((settled) => {
       try {
        const decision = scheduler.settle(settled.claim, settled.outcome.outcome, { error: settled.outcome.error });
        results.push({ ...settled, decision });
        return settled;
       } catch (error) {
        results.push({ ...settled, decision: { state: 'lost', reason: error.message } });
        return settled;
       }
      });
     running.set(key, work);
    }
   }
   if (running.size === 0) break;
   await Promise.allSettled([...running.values()]);
   running.clear();
   if (!progressed) break;
  }
  return results;
}
