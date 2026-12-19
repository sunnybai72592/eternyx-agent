// The mission lifecycle: one status for a mission, derived from the records.
//
// A mission's state is written in four places: the mission plane's thread
// status, the execution plane's state, the ledger's mission state, and — for
// what the agent remembers — the memory's episodes. Any host that wants to
// know "where is this mission?" has to read all of them, and two hosts that
// read them at different moments can answer differently. That is not a
// rounding error: a supervisor that believes a mission is running while
// another host has cancelled it will do work nobody wants done.
//
// So the lifecycle is *derived*, never stored. This module is the rule: given
// the records, it says what the mission's status is. There is no fourth copy
// of the truth to drift out of step with the other three.
//
// The precedence is deliberate:
//
//   * a mission that was **cancelled** is cancelled, whatever else says;
//   * a mission whose effect **cannot be read back** is waiting on a person,
//     not running — the execution plane enters that state and the thread
//     cannot express it;
//   * the **thread's own status** is the mission's status: the orchestrator
//     already sets it to `waiting` when the mission pauses for a person and
//     to `running` when it resumes;
//   * a mission whose work is **done** is `done`, and it is *settled* only
//     once its money has been settled too.
//
// The transitions are a table, not a sequence. A mission that is done cannot
// become running again, and a cancelled mission cannot be resumed. The table
// is the same for every host, so two hosts cannot disagree about what is
// allowed.
//
// What this does not close: a derived status is a reading of the records at
// one moment, and the records move between readings. It does not make the
// records move together — an advance touches the record that owns it, and
// the other records are read, not written. It does not decide *what* a
// mission's status should be; it says what the records say. And it says
// nothing about a mission's quality, its cost, or whether its outcome was
// any good.

export const LIFECYCLE_STATUSES = Object.freeze([
  'open',
  'running',
  'waiting',
  'done',
  'settled',
  'failed',
  'cancelled',
  'reconciliation_required',
  'unknown'
]);

// The statuses a caller may ask for. `unknown` and `reconciliation_required`
// are not asked for: the first is what the records say when a record is
// missing, and the second is entered by the execution plane when an effect
// cannot be read back.
export const LIFECYCLE_TARGETS = Object.freeze([
  'open',
  'running',
  'waiting',
  'done',
  'settled',
  'failed',
  'cancelled'
]);

// What a mission may become, from the status it is in.
export const LIFECYCLE_TRANSITIONS = Object.freeze({
  open: Object.freeze(['running', 'cancelled']),
  running: Object.freeze(['waiting', 'done', 'failed', 'cancelled']),
  waiting: Object.freeze(['running', 'cancelled']),
  done: Object.freeze(['settled']),
  settled: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
  reconciliation_required: Object.freeze(['running', 'cancelled']),
  unknown: Object.freeze([])
});

// The record that owns each status. An advance writes to the owner and to
// nothing else: one record, one transaction, one truth.
export const LIFECYCLE_OWNERS = Object.freeze({
  running: 'thread',
  waiting: 'thread',
  done: 'thread',
  failed: 'thread',
  settled: 'ledger',
  cancelled: 'execution',
  open: 'thread'
});

const THREAD_STATUSES = Object.freeze(['open', 'running', 'waiting', 'done', 'failed']);
const EXECUTION_STATES = Object.freeze([
  'pending_approval',
  'approved',
  'executing',
  'completed',
  'cancelled',
  'reconciliation_required'
]);

// The status of a mission, given the records that hold it.
//
// The records may be `null`: a mission that has no execution yet has not
// started, and a mission with no ledger row has not opened its money. A
// record that is missing is not an error — it is a fact about the mission.
export function deriveLifecycleStatus({ thread = null, execution = null, ledger = null } = {}) {
  const sources = {
    thread: thread ? thread.status : null,
    execution: execution ? execution.state : null,
    ledger: ledger ? ledger.state : null
  };

  // A mission that has no thread at all is not a mission this can speak
  // about. Reporting `open` for a mission that does not exist would be a
  // claim about nothing.
  if (!thread) return Object.freeze({ status: 'unknown', sources: Object.freeze(sources) });

  if (thread.status === 'failed') {
    return Object.freeze({ status: 'failed', sources: Object.freeze(sources) });
  }

  // The execution plane contributes the two facts the thread cannot express:
  // a cancellation, and an effect that cannot be read back.
  if (execution) {
    if (execution.state === 'cancelled') {
      return Object.freeze({ status: 'cancelled', sources: Object.freeze(sources) });
    }
    if (execution.state === 'reconciliation_required') {
      return Object.freeze({ status: 'reconciliation_required', sources: Object.freeze(sources) });
    }
  }

  // The thread's own status is the mission's status. The orchestrator sets it
  // to `waiting` when the mission pauses for a person, so the wait is already
  // expressed where it belongs.
  if (thread.status === 'done') {
    // The work is done. The mission is *settled* only once its money has been
    // settled too: done work with unsettled money is still open work.
    if (ledger && ledger.state === 'settled') {
      return Object.freeze({ status: 'settled', sources: Object.freeze(sources) });
    }
    return Object.freeze({ status: 'done', sources: Object.freeze(sources) });
  }

  if (THREAD_STATUSES.includes(thread.status)) {
    return Object.freeze({ status: thread.status, sources: Object.freeze(sources) });
  }

  return Object.freeze({ status: 'unknown', sources: Object.freeze(sources) });
}

// Whether a mission may become `to` from the status it is in.
export function lifecycleMayTransition(from, to) {
  if (!LIFECYCLE_STATUSES.includes(from)) return false;
  if (!LIFECYCLE_TARGETS.includes(to)) return false;
  return LIFECYCLE_TRANSITIONS[from].includes(to);
}

// The record that owns a target status.
export function lifecycleOwner(to) {
  return LIFECYCLE_OWNERS[to] ?? null;
}

export { EXECUTION_STATES };
