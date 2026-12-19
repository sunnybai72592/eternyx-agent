// The supervisor's loop, around one attempt.
//
// The store (`src/muse/hosted-supervisor.mjs`) knows what a work item is and
// what may happen to it next. It does not know how to tell that a worker
// stopped answering, because that is not a fact the database holds — it is
// the fact that a child process exited.
//
// This module is the part that watches. It starts an attempt, waits for it,
// and then does the one thing a supervisor exists to do:
//
//   * the attempt finished on its own → the work is done;
//   * the attempt died → the supervisor takes the item over, raises the
//     fence so the dead worker is locked out, asks whether the effect
//     happened, and decides from that answer alone.
//
// The decision is never "assume it did not happen". An effect that cannot be
// read back leaves the item in `reconciliation`, and the work is not
// attempted again.
//
// What this does not close: the evidence that a worker died is the exit of
// the process this module started. A worker that is merely *slow* — still
// running, holding its lease — is not dead, and this module will not take its
// work away; that is what the lease is for. The loop supervises one attempt
// at a time: there is no fleet, no queue runner and no heartbeat daemon
// here, and the drill is what has to start the next attempt. It does not
// check that the effect really happened — it asks somebody else
// (`inspectEffect`) and believes the answer.

const deny = code => { throw Error(code); };

export const SUPERVISION_OUTCOMES = Object.freeze([
  'succeeded',
  'rescheduled',
  'reconciliation',
  'failed',
  'died_before_claiming',
  'not_claimed'
]);

/**
 * Supervise one attempt of a work item.
 *
 * @param {object} options
 * @param {object} options.supervisor a `createHostedSupervisor` store
 * @param {{actor:string,tenant:string}} options.scope the actor and tenant
 * @param {string} options.workItemId the item to attempt
 * @param {string} options.worker the name of the worker that will try
 * @param {number} [options.leaseMs] the lease the attempt takes
 * @param {() => {done: Promise<{code:number|null,signal:string|null}>}} options.spawn
 *        starts the attempt and returns a handle whose `done` settles when
 *        the process exits
 * @param {() => Promise<{present:boolean|null}>} [options.inspectEffect]
 *        asks whether the effect happened; `null` means "nobody knows"
 * @param {number} [options.takeoverLeaseMs] the lease the supervisor takes
 * @returns {Promise<object>} the decision the supervisor made
 */
export async function superviseAttempt({
  supervisor,
  scope,
  workItemId,
  worker,
  leaseMs = 5000,
  spawn,
  inspectEffect = null,
  takeoverLeaseMs = 5000
} = {}) {
  if (!supervisor || typeof supervisor.read !== 'function') deny('SUPERVISOR_REQUIRED');
  if (typeof spawn !== 'function') deny('SPAWN_REQUIRED');
  if (inspectEffect !== null && typeof inspectEffect !== 'function') deny('INVALID_EFFECT_INSPECTOR');

  const child = spawn();
  if (!child || typeof child.done?.then !== 'function') deny('INVALID_SPAWN_HANDLE');
  const exit = await child.done;

  if (exit.code === 0 && !exit.signal) {
    const item = await supervisor.read(scope, workItemId);
    return Object.freeze({
      workItemId,
      outcome: item && item.state === 'succeeded' ? 'succeeded' : 'not_claimed',
      state: item ? item.state : null,
      exit
    });
  }

  // The worker did not finish. Take the item over before deciding anything:
  // the fence has to move, so that the dead worker cannot come back and
  // write with the fence it still believes it holds.
  const takeover = await supervisor.takeover(scope, workItemId, {
    worker: worker + '-supervisor',
    reason: 'WORKER_DIED',
    leaseMs: takeoverLeaseMs
  });
  if (!takeover.takenOver) {
    return Object.freeze({
      workItemId,
      outcome: takeover.reason === 'WORK_ITEM_NOT_RUNNING' ? 'not_claimed' : 'not_claimed',
      state: takeover.state ?? null,
      exit,
      takeover
    });
  }

  let present = null;
  if (inspectEffect) {
    const answer = await inspectEffect();
    present = answer && typeof answer.present === 'boolean' ? answer.present : null;
  }

  const decision = await supervisor.reconcile(scope, workItemId, {
    worker: takeover.worker,
    fenceToken: takeover.fenceToken,
    effectPresent: present
  });

  return Object.freeze({
    workItemId,
    outcome: decision.state === 'succeeded'
      ? 'succeeded'
      : decision.state === 'reconciliation'
        ? 'reconciliation'
        : decision.state === 'retry_wait'
          ? 'rescheduled'
          : 'failed',
    state: decision.state,
    retry: decision.retry === true,
    delayMs: decision.delayMs ?? null,
    reason: decision.reason,
    effectPresent: present,
    exit,
    takeover
  });
}
