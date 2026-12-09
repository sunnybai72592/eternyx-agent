import {openDurableScheduler} from './durable-scheduler.mjs';
import {randomUUID} from 'node:crypto';

// The bridge between the governed agent loop and the durable scheduler.
//
// Phase 1 gave the agent loop its gates: propose, validate, authorize,
// execute, verify. Phase 2 gave the scheduler its guarantees: a fenced
// lease, a classified failure, a retry budget and a dead-letter ledger.
//
// This module is where the two meet. Every tool call the model proposes and
// the sentinel authorizes becomes a work item in the shared scheduler
// ledger. That means three things the agent loop could not give on its own:
//
//   1. Fencing. A tool call is claimed under a fence token. A worker that
//      was paused past its lease cannot settle the call, so a stale call
//      can never overwrite the result of the call that legitimately took
//      over.
//
//   2. Classification. A failure is classified by the shared retry policy.
//      A governance denial is terminal and is written off immediately. A
//      transient worker failure is scheduled for a later attempt with
//      backoff. The agent loop still never re-runs a call on the model's
//      behalf: a retry is a durable, scheduled attempt for a later run,
//      not a second execution inside the same turn.
//
//   3. An honest trail. Work that was written off stays visible in the
//      dead-letter ledger with its reason, so an operator can review it
//      without guessing.
const deny = code => { throw Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// The store name in the shared ledger. Every agent tool call lives here, so
// one operator view covers them all.
const STORE = 'agent-tools';

export function openAgentMissionLedger ({ path, scope, clock = Date.now, random = Math.random, policy } = {}) {
  if (typeof path !== 'string' || path.length === 0) deny('INVALID_MISSION_LEDGER_PATH');
  if (!scope || !label(scope.actor) || !label(scope.tenant)) deny('INVALID_MISSION_LEDGER_SCOPE');
  const scheduler = openDurableScheduler(path, { mode: 'local-rehearsal', clock, random, policy });
  // A run owns its own work items. Two runs of the same agent session may
  // reuse a tool call identifier, so the run identifier is part of the key.
  const key = (runId, callId) => `${runId}-${callId}`;

  // Open one agent run. Its tool calls are claimed under this run's key.
  function openRun (runId = randomUUID()) {
    if (!label(runId)) deny('INVALID_MISSION_LEDGER_RUN');
    return Object.freeze({
      runId,
      // Claim one tool call. The claim is durable before the tool runs, so a
      // crash cannot leave the call unrecorded.
      claim (callId) {
        if (!label(callId)) deny('INVALID_MISSION_LEDGER_CALL');
        return scheduler.claim(STORE, key(runId, callId));
      },
      // Settle a claimed tool call. A completed call settles; a failed call
      // is classified by the shared policy, so a terminal failure is
      // dead-lettered and a transient failure is scheduled for a later
      // attempt.
      settle (held, outcome, detail = {}) {
        if (!held || typeof outcome !== 'string') deny('INVALID_MISSION_LEDGER_CLAIM');
        return scheduler.settle(held, outcome, detail);
      },
      // Release a claim that was never attempted, so it does not consume the
      // retry budget of the work item.
      release (held) {
        return scheduler.release(held);
      }
    });
  }

  return Object.freeze({
    store: STORE,
    openRun,
    status: () => scheduler.status(),
    deadLetters: () => scheduler.deadLetters(),
    events: limit => scheduler.events(limit),
    verify: () => scheduler.verify(),
    recoverExpired: () => scheduler.recoverExpired(),
    close: () => scheduler.close()
  });
}
