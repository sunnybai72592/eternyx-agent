import { openEscalationSurface } from './escalation-surface.mjs';

// The bridge from a mandate leaving its mandate to a human hearing about it.
//
// The supervisor already suspends on ambiguity. The ledger already refuses a
// stale fence and holds an unsettled action open forever. Both of them do
// the right thing quietly, and quiet is the problem: an operator watching
// the console sees an idle machine, not a blocked one.
//
// This module is the adapter between the two halves. It reads the states the
// supervisor and the ledger already produce and raises an escalation for
// each one that a human must decide about.
//
// The mapping is deliberately narrow. Only events that genuinely need a
// human are escalated:
//
//   - a supervisor suspension (the mandate stopped and will not guess)
//   - an exhausted budget (the mandate ran out of room)
//   - a lost lease (a newer fence took the slot away)
//   - an unsettled action (the outcome is unknown and must never be retried)
//
// It does not escalate ordinary progress. A cycle that ran, a claim that
// succeeded, an action that settled: none of those are escalations, and a
// queue that carries them becomes noise, and a queue that carries noise gets
// ignored.
//
// What this does not close: it does not know whether a human read the
// escalation. It does not deliver anything by itself — the surface's
// transport does that, and in rehearsal that transport is a local outbox.
// It does not resume a mandate: a resolved escalation is a recorded human
// decision, and the caller decides what to do with it.
export const SUPERVISOR_SUSPENSION_REASONS = Object.freeze([
  'TOOL_NOT_AUTHORIZED',
  'AMBIGUOUS_INTERRUPTION',
  'WORK_DEAD_LETTERED',
  'WORK_NOT_SETTLED'
]);

export const SUPERVISOR_BUDGET_REASONS = Object.freeze([
  'CYCLE_BUDGET_EXHAUSTED',
  'EXECUTION_BUDGET_EXHAUSTED',
  'MANDATE_EXPIRED'
]);

export function openMandateEscalationBridge(path, options = {}) {
  const surface = openEscalationSurface(path, options);
  const scope = options.scope;

  // Escalate a supervisor outcome.
  //
  // The supervisor reports what happened in its own vocabulary. This maps
  // that vocabulary onto the reasons the surface knows, and refuses anything
  // it does not recognise rather than inventing a reason for it.
  function fromSupervisor(result) {
    if (result === null || typeof result !== 'object') return { raised: false, reason: 'INVALID_SUPERVISOR_RESULT' };
    const mandateId = result.mandateId ?? result.id;
    if (!typeof mandateId === 'string' || mandateId.length === 0) return { raised: false, reason: 'INVALID_SUPERVISOR_RESULT' };
    const reason = result.reason;
    if (reason === null || reason === undefined) {
      // A cycle that completed or went idle is not an escalation.
      return { raised: false, reason: 'NOT_AN_ESCALATION' };
    }
    if (!SUPERVISOR_SUSPENSION_REASONS.includes(reason) && !SUPERVISOR_BUDGET_REASONS.includes(reason)) {
      return { raised: false, reason: 'UNKNOWN_SUPERVISOR_REASON' };
    }
    return surface.raise({
      mandateId,
      reason,
      subject: result.subject ?? `mandate ${mandateId} suspended with ${reason}`,
      evidence: Array.isArray(result.evidence) ? result.evidence : []
    });
  }

  // Escalate an unsettled action.
  //
  // The ledger keeps an action open when it cannot tell whether the action
  // took effect. That action must never be retried, so somebody has to decide
  // what actually happened. The escalation carries the action key and the
  // target, and the evidence is whatever the caller can vouch for.
  function fromLedgerAction(action) {
    if (action === null || typeof action !== 'object') return { raised: false, reason: 'INVALID_LEDGER_ACTION' };
    if (action.state !== 'reserved') return { raised: false, reason: 'NOT_AN_ESCALATION' };
    const mandateId = action.mandateId;
    if (typeof mandateId !== 'string' || mandateId.length === 0) return { raised: false, reason: 'INVALID_LEDGER_ACTION' };
    return surface.raise({
      mandateId,
      reason: 'ACTION_UNCERTAIN',
      subject: `action ${action.actionKey ?? 'unknown'} (${action.kind ?? 'unknown'}) on ${action.target ?? 'unknown'}`,
      evidence: Array.isArray(action.evidence) ? action.evidence : []
    });
  }

  // Escalate a lost lease: a newer fence took the slot away from this host.
  function fromLeaseLoss(loss) {
    if (loss === null || typeof loss !== 'object') return { raised: false, reason: 'INVALID_LEASE_LOSS' };
    const mandateId = loss.mandateId;
    if (typeof mandateId !== 'string' || mandateId.length === 0) return { raised: false, reason: 'INVALID_LEASE_LOSS' };
    return surface.raise({
      mandateId,
      reason: 'LEASE_LOST',
      subject: `slot ${loss.slot ?? 'unknown'} taken over by fence ${loss.fence ?? 'unknown'}`,
      evidence: Array.isArray(loss.evidence) ? loss.evidence : []
    });
  }

  function close() { surface.close(); }

  return Object.freeze({
    surface,
    scope,
    fromSupervisor,
    fromLedgerAction,
    fromLeaseLoss,
    close
  });
}
