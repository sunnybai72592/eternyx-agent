// The hosted supervision plane: who is doing the work, and what happens when
// the worker stops answering.
//
// The execution plane keeps the *state* of a mission and the mission plane
// keeps its thread, but neither of them can answer the question a supervisor
// has to answer: the worker was doing something, and now it is not. What may
// be done again? That is not a question a record answers on its own, because
// the answer depends on whether the *effect* happened — and the effect is
// outside the database.
//
// So this module keeps three records:
//
//   * a **work item** — the work, where it is in its life, how many attempts
//     it has had, the **fence** of the attempt that owns it now, when that
//     attempt's lease runs out, and when the item may be attempted again;
//   * an **attempt** — one row per try, with the phase it reached and how it
//     ended. The phase is what separates an *unambiguous* interruption from
//     an ambiguous one: an attempt that never left `claimed` cannot have
//     performed its effect, so the work may be attempted again, and an attempt
//     that reached `effect_started` may have performed it, so it may not;
//   * a **supervisor event** — the append-only history of what the supervisor
//     was asked to do and what it decided.
//
// The rule the module exists to enforce: **an interruption whose outcome is
// unknown is never retried.** It goes to `reconciliation` and waits for a
// human or a read-back. A retry of an ambiguous interruption is how one piece
// of work happens twice.
//
// The retry decision itself is not invented here. `src/retry-policy.mjs` is
// the one place in the system that says what "retryable" means, so a
// supervision retry and a scheduler retry cannot disagree about the same
// failure.
//
// What this does not close: this module records the supervisor's decisions;
// it does not make them and it cannot see that a worker died. The evidence
// that a worker died is the supervisor's own observation of the process —
// the exit of a child it started — and the database only learns it when the
// supervisor says so. This module cannot prove that an effect happened: an
// item in `reconciliation` says that nobody knows, and only a read-back of
// the effect itself can change that. It does not run a worker, schedule one,
// or keep a lease alive: the lease here is a timestamp, not a lock, and a host
// that stops renewing it has lost it. It says nothing about whether the work
// was any good.

import {
  defaultRetryPolicy,
  retryDecision,
  validateRetryPolicy
} from '../retry-policy.mjs';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const effectKeyOK = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const scopeOK = v => v !== null && typeof v === 'object' && label(v.actor) && label(v.tenant);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export const SUPERVISION_SCHEMA = 'eternyx_agent_supervision';
export const SUPERVISION_TABLES = Object.freeze({
  workItems: SUPERVISION_SCHEMA + '.work_items',
  attempts: SUPERVISION_SCHEMA + '.attempts',
  events: SUPERVISION_SCHEMA + '.supervisor_events'
});

// The life of a work item.
export const SUPERVISION_STATES = Object.freeze([
  'pending',
  'running',
  'retry_wait',
  'succeeded',
  'failed',
  'reconciliation'
]);

// How far an attempt got. `claimed` means the effect certainly did not
// happen; `effect_started` means it may have.
export const ATTEMPT_PHASES = Object.freeze(['claimed', 'effect_started', 'effect_done']);

// How an attempt ended.
export const ATTEMPT_OUTCOMES = Object.freeze(['succeeded', 'failed', 'interrupted']);

export const EFFECT_MODES = Object.freeze(['keyed', 'unkeyed']);

// The failure code the supervisor uses when a worker died without saying
// why. It is in the shared retry list, so a crash is retryable *as a
// failure*; whether it is safe to retry is decided separately, by whether the
// effect can be shown not to have happened.
export const WORKER_CRASHED = 'WORKER_CRASHED';
export const EFFECT_OUTCOME_UNKNOWN = 'EFFECT_OUTCOME_UNKNOWN';

function json(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

function mapWorkItem(row) {
  return Object.freeze({
    actor: row.actor,
    tenant: row.tenant,
    accountId: row.account_id,
    workItemId: row.work_item_id,
    kind: row.kind,
    state: row.state,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    fenceToken: Number(row.fence_token),
    worker: row.worker ?? null,
    leaseExpiresAtMs: row.lease_expires_at_ms === null || row.lease_expires_at_ms === undefined
      ? null
      : Number(row.lease_expires_at_ms),
    nextAttemptAtMs: Number(row.next_attempt_at_ms),
    lastError: row.last_error ?? null,
    effect: Object.freeze({ key: row.effect_key ?? null, mode: row.effect_mode ?? null }),
    receipt: json(row.receipt),
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms)
  });
}

function mapAttempt(row) {
  return Object.freeze({
    workItemId: row.work_item_id,
    attemptNo: Number(row.attempt_no),
    worker: row.worker,
    fenceToken: Number(row.fence_token),
    phase: row.phase,
    outcome: row.outcome ?? null,
    errorCode: row.error_code ?? null,
    startedAt: Number(row.started_at_ms),
    endedAt: row.ended_at_ms === null || row.ended_at_ms === undefined ? null : Number(row.ended_at_ms)
  });
}

export function createHostedSupervisor({
  client,
  accountId,
  clock = Date.now,
  policy = undefined,
  random = Math.random
} = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (!label(accountId)) deny('INVALID_SUPERVISION_ACCOUNT');
  if (typeof clock !== 'function') deny('INVALID_SUPERVISION_CONFIG');
  const retryPolicy = validateRetryPolicy(policy);
  let closed = false;

  const query = async (text, parameters = []) => {
    if (closed) deny('SUPERVISION_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'SUPERVISION_QUERY_FAILED');
    }
  };

  const inTransaction = async fn => {
    if (closed) deny('SUPERVISION_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'SUPERVISION_QUERY_FAILED');
        }
      }
    }));
  };

  // Every read and every write names the account this supervisor is bound
  // to. The account is not a parameter the caller chooses: it is fixed when
  // the store is opened, so another account in the same tenant cannot read
  // or touch what belongs to this one.
  const key = scope => {
    if (!scopeOK(scope)) deny('INVALID_SUPERVISION_SCOPE');
    return [scope.actor, scope.tenant, accountId];
  };

  const event = async (tx, scope, workItemId, name, worker, fenceToken, detail) => {
    await tx.query(
      'insert into ' + SUPERVISION_TABLES.events +
      ' (actor,tenant,account_id,work_item_id,event,worker,fence_token,detail,at_ms)' +
      ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [
        scope.actor,
        scope.tenant,
        accountId,
        workItemId,
        name,
        worker ?? null,
        fenceToken ?? null,
        detail === undefined ? null : JSON.stringify(detail),
        clock()
      ]
    );
  };

  const readRow = async (tx, scope, workItemId) => {
    const found = await tx.query(
      'select * from ' + SUPERVISION_TABLES.workItems +
      ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
      [...key(scope), workItemId]
    );
    return found.rows.length ? found.rows[0] : null;
  };

  // The fence check. Every write that depends on ownership goes through it,
  // so a worker that was superseded cannot write even though it is still
  // running.
  const assertFence = async (tx, scope, workItemId, worker, fenceToken) => {
    const row = await readRow(tx, scope, workItemId);
    if (!row) deny('WORK_ITEM_NOT_FOUND');
    if (row.worker !== worker || Number(row.fence_token) !== fenceToken) deny('SUPERVISION_FENCE_LOST');
    if (row.state !== 'running') deny('WORK_ITEM_NOT_RUNNING');
    return row;
  };

  const supervisor = {
    mode: 'hosted',
    accountId,

    // Put a piece of work on the list. Enqueueing the same item twice is one
    // item: the second call does not reset the state of the first.
    async enqueue(scope, { workItemId, kind, effectKey: key_, effectMode, maxAttempts = 3 } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(kind)) deny('INVALID_WORK_ITEM_KIND');
      if (key_ !== undefined && key_ !== null && !effectKeyOK(key_)) deny('INVALID_EFFECT_KEY');
      if (effectMode !== undefined && effectMode !== null && !EFFECT_MODES.includes(effectMode)) {
        deny('INVALID_EFFECT_MODE');
      }
      if (!integer(maxAttempts, 1, 16)) deny('INVALID_MAX_ATTEMPTS');
      const at = clock();
      const inserted = await query(
        'insert into ' + SUPERVISION_TABLES.workItems +
        ' (actor,tenant,account_id,work_item_id,kind,effect_key,effect_mode,state,attempts,max_attempts,' +
        'fence_token,next_attempt_at_ms,created_at_ms,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7,\'pending\',0,$8,0,$9,$9,$9)' +
        ' on conflict (actor,tenant,account_id,work_item_id) do nothing returning *',
        [
          scopeKey[0],
          scopeKey[1],
          scopeKey[2],
          workItemId,
          kind,
          key_ ?? null,
          effectMode ?? null,
          maxAttempts,
          at
        ]
      );
      if (inserted.rows.length) return mapWorkItem(inserted.rows[0]);
      const existing = await readRow({ query }, scope, workItemId);
      if (!existing) deny('WORK_ITEM_NOT_FOUND');
      return mapWorkItem(existing);
    },

    // Read the item, with the history of its attempts.
    async read(scope, workItemId) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      const found = await query(
        'select * from ' + SUPERVISION_TABLES.workItems +
        ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
        [...scopeKey, workItemId]
      );
      if (!found.rows.length) return null;
      const item = mapWorkItem(found.rows[0]);
      const history = await supervisor.attempts(scope, workItemId);
      const log = await supervisor.events(scope, workItemId);
      return Object.freeze({ ...item, attemptHistory: history, events: log });
    },

    // Take the item and start an attempt.
    //
    // A live lease held by another worker is refused: that worker is
    // working on it. A lease that has run out is taken over with a higher
    // fence, and every write the old owner attempts carries the lower fence
    // and is refused. An item that is waiting for its next attempt is refused
    // until that moment, so a backoff is a backoff and not a suggestion.
    async claim(scope, workItemId, { worker, leaseMs = 5000 } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!integer(leaseMs, 1, 24 * 60 * 60 * 1000)) deny('INVALID_SUPERVISION_LEASE');
      return inTransaction(async tx => {
        const at = clock();
        const row = await readRow(tx, scope, workItemId);
        if (!row) deny('WORK_ITEM_NOT_FOUND');
        const lease = row.lease_expires_at_ms === null || row.lease_expires_at_ms === undefined
          ? 0
          : Number(row.lease_expires_at_ms);
        if (row.state === 'running' && lease > at && row.worker !== worker) {
          return Object.freeze({
            claimed: false,
            reason: 'WORK_ITEM_HELD',
            fenceToken: Number(row.fence_token),
            worker: row.worker,
            leaseExpiresAtMs: lease
          });
        }
        if (row.state === 'running' && lease > at && row.worker === worker) {
          // The same worker asking again is a renewal, not a new attempt.
          const renewed = await tx.query(
            'update ' + SUPERVISION_TABLES.workItems +
            ' set lease_expires_at_ms=$5, updated_at_ms=$6' +
            ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 returning *',
            [...scopeKey, workItemId, at + leaseMs, at]
          );
          return Object.freeze({
            claimed: true,
            renewed: true,
            fenceToken: Number(renewed.rows[0].fence_token),
            attemptNo: Number(renewed.rows[0].attempts),
            leaseExpiresAtMs: at + leaseMs
          });
        }
        if (!['pending', 'retry_wait', 'running'].includes(row.state)) {
          return Object.freeze({ claimed: false, reason: 'WORK_ITEM_NOT_RUNNABLE', state: row.state });
        }
        if (Number(row.next_attempt_at_ms) > at) {
          return Object.freeze({
            claimed: false,
            reason: 'WORK_ITEM_NOT_DUE',
            nextAttemptAtMs: Number(row.next_attempt_at_ms)
          });
        }
        if (Number(row.attempts) >= Number(row.max_attempts)) {
          return Object.freeze({
            claimed: false,
            reason: 'RETRY_BUDGET_EXHAUSTED',
            attempts: Number(row.attempts)
          });
        }
        const fenceToken = Number(row.fence_token) + 1;
        const attemptNo = Number(row.attempts) + 1;
        const updated = await tx.query(
          'update ' + SUPERVISION_TABLES.workItems +
          ' set state=\'running\', worker=$5, fence_token=$6, attempts=$7, lease_expires_at_ms=$8,' +
          ' updated_at_ms=$9' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 returning *',
          [...scopeKey, workItemId, worker, fenceToken, attemptNo, at + leaseMs, at]
        );
        await tx.query(
          'insert into ' + SUPERVISION_TABLES.attempts +
          ' (actor,tenant,account_id,work_item_id,attempt_no,worker,fence_token,phase,started_at_ms)' +
          ' values ($1,$2,$3,$4,$5,$6,$7,\'claimed\',$8)',
          [...scopeKey, workItemId, attemptNo, worker, fenceToken, at]
        );
        await event(tx, scope, workItemId, 'claimed', worker, fenceToken, { attemptNo });
        // The attempt is announced while the transaction is still open, so
        // that a supervisor watching this worker knows the item is taken
        // before the worker can die. It is written first and it is not
        // allowed to fail the claim: the claim is the fact.
        try {
          await tx.query(
            'select pg_notify($1,$2)',
            [
              'eternyx_agent_supervision',
              JSON.stringify({ workItemId, worker, fenceToken, attemptNo })
            ]
          );
        } catch {
          // A database that cannot notify still holds the claim.
        }
        return Object.freeze({
          claimed: true,
          renewed: false,
          fenceToken,
          attemptNo,
          leaseExpiresAtMs: at + leaseMs,
          state: updated.rows.length ? updated.rows[0].state : 'running'
        });
      });
    },

    // Say how far the attempt has got. `effect_started` is written *before*
    // the effect happens, so an attempt that died there may have performed
    // it and an attempt that died at `claimed` certainly did not.
    async markPhase(scope, workItemId, { worker, fenceToken, phase } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!integer(fenceToken, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_SUPERVISION_FENCE');
      if (!ATTEMPT_PHASES.includes(phase)) deny('INVALID_ATTEMPT_PHASE');
      return inTransaction(async tx => {
        await assertFence(tx, scope, workItemId, worker, fenceToken);
        const changed = await tx.query(
          'update ' + SUPERVISION_TABLES.attempts +
          ' set phase=$5' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4' +
          ' and attempt_no=(select attempts from ' + SUPERVISION_TABLES.workItems +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4)' +
          ' and ended_at_ms is null returning *',
          [...scopeKey, workItemId, phase]
        );
        if (!changed.rows.length) deny('SUPERVISION_ATTEMPT_NOT_OPEN');
        await event(tx, scope, workItemId, phase, worker, fenceToken, null);
        return mapAttempt(changed.rows[0]);
      });
    },

    // The work was done.
    async complete(scope, workItemId, { worker, fenceToken, receipt = null } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!integer(fenceToken, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_SUPERVISION_FENCE');
      if (receipt !== null && (typeof receipt !== 'object' || Array.isArray(receipt))) {
        deny('INVALID_SUPERVISION_RECEIPT');
      }
      return inTransaction(async tx => {
        const at = clock();
        await assertFence(tx, scope, workItemId, worker, fenceToken);
        const closed = await tx.query(
          'update ' + SUPERVISION_TABLES.attempts +
          ' set outcome=\'succeeded\', ended_at_ms=$5' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4' +
          ' and ended_at_ms is null returning *',
          [...scopeKey, workItemId, at]
        );
        if (!closed.rows.length) deny('SUPERVISION_ATTEMPT_NOT_OPEN');
        await tx.query(
          'update ' + SUPERVISION_TABLES.workItems +
          ' set state=\'succeeded\', receipt=$5, last_error=null, updated_at_ms=$6' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
          [...scopeKey, workItemId, receipt === null ? null : JSON.stringify(receipt), at]
        );
        await event(tx, scope, workItemId, 'completed', worker, fenceToken, null);
        return Object.freeze({ state: 'succeeded', workItemId, at });
      });
    },

    // The attempt failed with a known code. Whether the work may be tried
    // again is the shared retry policy's answer, not this module's.
    async fail(scope, workItemId, { worker, fenceToken, errorCode } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!integer(fenceToken, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_SUPERVISION_FENCE');
      if (typeof errorCode !== 'string' || errorCode.length === 0 || errorCode.length > 128) {
        deny('INVALID_FAILURE_CODE');
      }
      return inTransaction(async tx => {
        const at = clock();
        const row = await assertFence(tx, scope, workItemId, worker, fenceToken);
        await tx.query(
          'update ' + SUPERVISION_TABLES.attempts +
          ' set outcome=\'failed\', error_code=$5, ended_at_ms=$6' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 and ended_at_ms is null',
          [...scopeKey, workItemId, errorCode, at]
        );
        const decision = retryDecision(Number(row.attempts), errorCode, retryPolicy, random);
        const nextAttemptAtMs = decision.retry ? at + decision.delayMs : at;
        await tx.query(
          'update ' + SUPERVISION_TABLES.workItems +
          ' set state=$5, last_error=$6, next_attempt_at_ms=$7, updated_at_ms=$8' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
          [
            scopeKey[0],
            scopeKey[1],
            scopeKey[2],
            workItemId,
            decision.retry ? 'retry_wait' : 'failed',
            errorCode,
            nextAttemptAtMs,
            at
          ]
        );
        await event(tx, scope, workItemId, decision.retry ? 'retry_scheduled' : 'failed', worker, fenceToken, {
          errorCode,
          reason: decision.reason,
          delayMs: decision.delayMs ?? null
        });
        return Object.freeze({
          workItemId,
          state: decision.retry ? 'retry_wait' : 'failed',
          retry: decision.retry,
          reason: decision.reason,
          kind: decision.kind,
          delayMs: decision.delayMs ?? null,
          nextAttemptAtMs
        });
      });
    },

    // Take the item over from a worker that is not answering.
    //
    // The evidence that the worker died is the supervisor's own observation
    // of the process, and the database cannot check it. The takeover is
    // therefore honest about its source: it raises the fence so that the old
    // owner is locked out, and it says why in the event log.
    async takeover(scope, workItemId, { worker, reason = 'WORKER_DIED', leaseMs = 5000 } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!label(reason)) deny('INVALID_TAKEOVER_REASON');
      if (!integer(leaseMs, 1, 24 * 60 * 60 * 1000)) deny('INVALID_SUPERVISION_LEASE');
      return inTransaction(async tx => {
        const at = clock();
        const row = await readRow(tx, scope, workItemId);
        if (!row) deny('WORK_ITEM_NOT_FOUND');
        if (row.state !== 'running') {
          return Object.freeze({ takenOver: false, reason: 'WORK_ITEM_NOT_RUNNING', state: row.state });
        }
        const fenceToken = Number(row.fence_token) + 1;
        await tx.query(
          'update ' + SUPERVISION_TABLES.workItems +
          ' set worker=$5, fence_token=$6, lease_expires_at_ms=$7, updated_at_ms=$8' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
          [...scopeKey, workItemId, worker, fenceToken, at + leaseMs, at]
        );
        await event(tx, scope, workItemId, 'takeover', worker, fenceToken, { reason });
        return Object.freeze({
          takenOver: true,
          workItemId,
          worker,
          fenceToken,
          leaseExpiresAtMs: at + leaseMs,
          reason
        });
      });
    },

    // Decide what an interrupted attempt means.
    //
    // `effectPresent` is the answer to the only question that matters:
    //
    //   * `true` — the effect happened. The work is done, the item is
    //     succeeded, and it is not attempted again: the effect happened once.
    //   * `false` — the effect did not happen. The work may be attempted
    //     again, after a backoff, if the retry budget allows it.
    //   * `null` — nobody knows. The item goes to `reconciliation` and waits.
    //     It is not retried, because retrying an unknown outcome is how one
    //     piece of work happens twice.
    async reconcile(scope, workItemId, { worker, fenceToken, effectPresent, receipt = null } = {}) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      if (!label(worker)) deny('INVALID_SUPERVISION_WORKER');
      if (!integer(fenceToken, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_SUPERVISION_FENCE');
      if (effectPresent !== true && effectPresent !== false && effectPresent !== null) {
        deny('INVALID_EFFECT_OUTCOME');
      }
      return inTransaction(async tx => {
        const at = clock();
        const row = await assertFence(tx, scope, workItemId, worker, fenceToken);
        await tx.query(
          'update ' + SUPERVISION_TABLES.attempts +
          ' set outcome=\'interrupted\', error_code=$5, ended_at_ms=$6' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 and ended_at_ms is null',
          [...scopeKey, workItemId, WORKER_CRASHED, at]
        );
        if (effectPresent === true) {
          await tx.query(
            'update ' + SUPERVISION_TABLES.workItems +
            ' set state=\'succeeded\', receipt=$5, last_error=null, updated_at_ms=$6' +
            ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
            [...scopeKey, workItemId, receipt === null ? null : JSON.stringify(receipt), at]
          );
          await event(tx, scope, workItemId, 'reconciled', worker, fenceToken, { effectPresent: true });
          return Object.freeze({
            workItemId,
            state: 'succeeded',
            retry: false,
            reason: 'EFFECT_ALREADY_PERFORMED',
            nextAttemptAtMs: Number(row.next_attempt_at_ms)
          });
        }
        if (effectPresent === null) {
          await tx.query(
            'update ' + SUPERVISION_TABLES.workItems +
            ' set state=\'reconciliation\', last_error=$5, updated_at_ms=$6' +
            ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
            [...scopeKey, workItemId, EFFECT_OUTCOME_UNKNOWN, at]
          );
          await event(tx, scope, workItemId, 'reconciliation_required', worker, fenceToken, { effectPresent: null });
          return Object.freeze({
            workItemId,
            state: 'reconciliation',
            retry: false,
            reason: EFFECT_OUTCOME_UNKNOWN,
            nextAttemptAtMs: Number(row.next_attempt_at_ms)
          });
        }
        const decision = retryDecision(Number(row.attempts), WORKER_CRASHED, retryPolicy, random);
        const nextAttemptAtMs = decision.retry ? at + decision.delayMs : at;
        await tx.query(
          'update ' + SUPERVISION_TABLES.workItems +
          ' set state=$5, last_error=$6, next_attempt_at_ms=$7, updated_at_ms=$8' +
          ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4',
          [
            scopeKey[0],
            scopeKey[1],
            scopeKey[2],
            workItemId,
            decision.retry ? 'retry_wait' : 'failed',
            WORKER_CRASHED,
            nextAttemptAtMs,
            at
          ]
        );
        await event(tx, scope, workItemId, decision.retry ? 'retry_scheduled' : 'failed', worker, fenceToken, {
          effectPresent: false,
          reason: decision.reason,
          delayMs: decision.delayMs ?? null
        });
        return Object.freeze({
          workItemId,
          state: decision.retry ? 'retry_wait' : 'failed',
          retry: decision.retry,
          reason: decision.reason,
          kind: decision.kind,
          delayMs: decision.delayMs ?? null,
          nextAttemptAtMs
        });
      });
    },

    // The history of the attempts.
    async attempts(scope, workItemId) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      const found = await query(
        'select * from ' + SUPERVISION_TABLES.attempts +
        ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 order by attempt_no',
        [...scopeKey, workItemId]
      );
      return found.rows.map(mapAttempt);
    },

    // The history of what the supervisor was asked to do.
    async events(scope, workItemId) {
      const scopeKey = key(scope);
      if (!label(workItemId)) deny('INVALID_WORK_ITEM_ID');
      const found = await query(
        'select * from ' + SUPERVISION_TABLES.events +
        ' where actor=$1 and tenant=$2 and account_id=$3 and work_item_id=$4 order by id',
        [...scopeKey, workItemId]
      );
      return found.rows.map(row => Object.freeze({
        event: row.event,
        worker: row.worker ?? null,
        fenceToken: row.fence_token === null || row.fence_token === undefined ? null : Number(row.fence_token),
        detail: json(row.detail),
        at: Number(row.at_ms)
      }));
    },

    close() {
      closed = true;
    }
  };

  return Object.freeze(supervisor);
}

export { defaultRetryPolicy };
