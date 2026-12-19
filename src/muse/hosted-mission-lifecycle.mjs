// The hosted mission lifecycle.
//
// A mission's state is written in three places: the mission plane's thread
// status, the execution plane's state and the ledger's mission state. This
// module is the one place that says what the mission's status *is* — and it
// says it by **deriving** it from those records, not by keeping a fourth copy
// of the truth.
//
// What this module adds on top of the derivation
// (`src/muse/mission-lifecycle.mjs`) is the part the records cannot answer:
//
//   * a **claim** — who holds the mission's lifecycle right now, and with what
//     **fence**. The fence is monotonic per mission, so a host that was
//     displaced cannot come back and advance the mission with an old token:
//     it is locked out, not merely slow;
//   * a **transition** — the history of what the lifecycle was asked to do:
//     where the mission was, where it was sent, by whom, and when.
//
// An advance writes to the record that **owns** the target status — the
// thread for `running`, `waiting`, `done` and `failed`; the execution plane
// for `cancelled`; the ledger for `settled` — and to nothing else. One
// record, one transaction, one truth: the other records are read, not
// written. The transition row is appended afterwards, so the history is a
// record of what was asked for and not a proof that the record moved.
//
// What this does not close: the derived status is a reading of the records at
// one moment, and the records move between readings. This module does not
// make a mission's records move together in one transaction, so a mission
// can be read in the middle of a move. It does not decide what a mission's
// status should be, and it says nothing about a mission's quality or its
// cost.

import { createHostedThreadStore } from './hosted-thread-store.mjs';
import { createHostedExecutionStore } from './hosted-execution-store.mjs';
import { createHostedCostLedger } from './hosted-cost-ledger.mjs';
import {
  deriveLifecycleStatus,
  lifecycleMayTransition,
  lifecycleOwner,
  LIFECYCLE_TARGETS
} from './mission-lifecycle.mjs';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK = v =>
  v !== null && typeof v === 'object' && label(v.actor) && label(v.tenant);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export const LIFECYCLE_SCHEMA = 'eternyx_agent_lifecycle';
export const LIFECYCLE_TABLES = Object.freeze({
  claims: LIFECYCLE_SCHEMA + '.claims',
  transitions: LIFECYCLE_SCHEMA + '.transitions'
});

export function createHostedMissionLifecycle({ client, accountId, clock = Date.now } = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (!label(accountId)) deny('INVALID_LIFECYCLE_ACCOUNT');
  if (typeof clock !== 'function') deny('INVALID_LIFECYCLE_CONFIG');
  let closed = false;

  const query = async (text, parameters = []) => {
    if (closed) deny('LIFECYCLE_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'LIFECYCLE_QUERY_FAILED');
    }
  };

  const inTransaction = async fn => {
    if (closed) deny('LIFECYCLE_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'LIFECYCLE_QUERY_FAILED');
        }
      }
    }));
  };

  const threads = createHostedThreadStore({ client, clock });
  const executions = createHostedExecutionStore({ client, clock });
  const ledger = createHostedCostLedger({ client, accountId, clock });

  const scope = value => {
    if (!scopeOK(value)) deny('INVALID_LIFECYCLE_SCOPE');
    return [value.actor, value.tenant, accountId];
  };

  // The three records that hold a mission's state, read together.
  //
  // The account boundary is the ledger's row: the ledger is the one record in
  // this plane that is bound to an **account** rather than to a tenant. A
  // mission that the account has no money row for is not the account's
  // mission, so the thread and the execution are not shown to it either —
  // they are tenant-scoped, and a tenant-scoped record read by an account
  // that does not own the mission would leak what another account is doing.
  const records = async (value, missionId) => {
    if (!label(missionId)) deny('INVALID_MISSION_ID');
    const thread = await threads.mission(value, missionId);
    const execution = await executions.execution(value, missionId);
    const money = await ledger.state(value, missionId);
    if (!money) return { thread: null, execution: null, ledger: null };
    const owned = execution && execution.accountId === accountId ? execution : null;
    return { thread, execution: owned, ledger: money };
  };

  // Read a mission's lifecycle: one status, and the records it was derived
  // from, so a reader can check the derivation rather than trust it.
  const read = async (value, missionId) => {
    scope(value);
    const found = await records(value, missionId);
    const derived = deriveLifecycleStatus(found);
    const claim = await currentClaim(value, missionId);
    const history = await transitions(value, missionId);
    return Object.freeze({
      missionId,
      status: derived.status,
      sources: derived.sources,
      thread: found.thread,
      execution: found.execution,
      ledger: found.ledger,
      claim,
      transitions: history,
      accountId
    });
  };

  // The history of what the lifecycle was asked to do.
  const transitions = async (value, missionId) => {
    const key = scope(value);
    if (!label(missionId)) deny('INVALID_MISSION_ID');
    const found = await query(
      'select seq, from_status, to_status, worker, fence_token, at_ms' +
      ' from ' + LIFECYCLE_TABLES.transitions +
      ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4 order by seq',
      [...key, missionId]
    );
    return found.rows.map(row => ({
      seq: Number(row.seq),
      from: row.from_status,
      to: row.to_status,
      worker: row.worker,
      fenceToken: Number(row.fence_token),
      at: Number(row.at_ms)
    }));
  };

  const currentClaim = async (value, missionId) => {
    const key = scope(value);
    if (!label(missionId)) deny('INVALID_MISSION_ID');
    const found = await query(
      'select worker, fence_token, expires_at_ms from ' + LIFECYCLE_TABLES.claims +
      ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
      [...key, missionId]
    );
    if (!found.rows.length) return null;
    const row = found.rows[0];
    return {
      worker: row.worker,
      fenceToken: Number(row.fence_token),
      expiresAtMs: Number(row.expires_at_ms)
    };
  };

  // Take the mission's lifecycle, or take it over from a worker whose lease
  // has expired. A live claim by another worker is refused: that worker is
  // working on it.
  const claim = async (value, missionId, { worker, leaseMs = 5000 } = {}) => {
    const key = scope(value);
    if (!label(missionId)) deny('INVALID_MISSION_ID');
    if (!label(worker)) deny('INVALID_LIFECYCLE_WORKER');
    if (!integer(leaseMs, 1, 60000)) deny('INVALID_LIFECYCLE_LEASE');
    return inTransaction(async tx => {
      const at = clock();
      const found = await tx.query(
        'select worker, fence_token, expires_at_ms from ' + LIFECYCLE_TABLES.claims +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4 for update',
        [...key, missionId]
      );
      const prior = found.rows.length ? found.rows[0] : null;
      if (prior && prior.worker !== worker && Number(prior.expires_at_ms) > at) {
        deny('LIFECYCLE_CLAIMED');
      }
      // The fence is monotonic: a host that comes back with an old token is
      // locked out, not merely slow.
      const fenceToken = prior ? Number(prior.fence_token) + 1 : 1;
      const expiresAtMs = at + leaseMs;
      await tx.query(
        'insert into ' + LIFECYCLE_TABLES.claims +
        ' (actor,tenant,account_id,mission_id,worker,fence_token,expires_at_ms,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7,$8)' +
        ' on conflict (actor,tenant,account_id,mission_id)' +
        ' do update set worker=$5, fence_token=$6, expires_at_ms=$7, updated_at_ms=$8',
        [...key, missionId, worker, fenceToken, expiresAtMs, at]
      );
      return Object.freeze({ missionId, worker, fenceToken, expiresAtMs });
    });
  };

  // Move a mission. The transition is checked against the mission's *derived*
  // status, so an illegal move is refused before any record is touched, and
  // the move is applied to the record that owns the target status.
  const advance = async (value, missionId, { to, worker, fenceToken, amountMicro = 0 } = {}) => {
    scope(value);
    if (!label(missionId)) deny('INVALID_MISSION_ID');
    if (!LIFECYCLE_TARGETS.includes(to)) deny('INVALID_LIFECYCLE_STATUS');
    if (!label(worker)) deny('INVALID_LIFECYCLE_WORKER');
    if (!integer(fenceToken, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_LIFECYCLE_FENCE');

    const claim = await currentClaim(value, missionId);
    if (!claim) deny('LIFECYCLE_NOT_CLAIMED');
    if (claim.worker !== worker || claim.fenceToken !== fenceToken) deny('LIFECYCLE_FENCE_LOST');

    const found = await records(value, missionId);
    const derived = deriveLifecycleStatus(found);
    if (!lifecycleMayTransition(derived.status, to)) {
      deny('LIFECYCLE_TRANSITION_REFUSED');
    }

    const owner = lifecycleOwner(to);
    if (owner === 'thread') {
      const thread = found.thread;
      if (!thread) deny('LIFECYCLE_NOT_ADVANCABLE');
      await threads.setStatus(value, thread.threadId, to);
    } else if (owner === 'execution') {
      if (!found.execution) deny('LIFECYCLE_NOT_ADVANCABLE');
      const cancelled = await executions.cancel(value, missionId);
      if (!cancelled) deny('LIFECYCLE_NOT_ADVANCABLE');
    } else if (owner === 'ledger') {
      if (!found.ledger) deny('LIFECYCLE_NOT_ADVANCABLE');
      if (!integer(amountMicro, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_COST_AMOUNT');
      await ledger.closeMission(value, missionId, amountMicro);
    } else {
      deny('LIFECYCLE_NOT_ADVANCABLE');
    }

    // The history is appended after the move: it says what was asked for, and
    // the record it points at is the truth about what happened.
    const at = clock();
    await inTransaction(async tx => {
      const seq = await tx.query(
        'select coalesce(max(seq),0)+1 as seq from ' + LIFECYCLE_TABLES.transitions +
        ' where actor=$1 and tenant=$2 and account_id=$3 and mission_id=$4',
        [...scope(value), missionId]
      );
      const next = Number(seq.rows[0].seq);
      await tx.query(
        'insert into ' + LIFECYCLE_TABLES.transitions +
        ' (actor,tenant,account_id,mission_id,seq,from_status,to_status,worker,fence_token,at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [...scope(value), missionId, next, derived.status, to, worker, fenceToken, at]
      );
    });

    return Object.freeze({
      missionId,
      from: derived.status,
      to,
      owner,
      worker,
      fenceToken,
      at
    });
  };

  const close = () => { closed = true; };

  return Object.freeze({
    mode: 'hosted',
    accountId,
    read,
    claim,
    advance,
    transitions,
    currentClaim,
    close
  });
}
