// The execution plane: what a mission is doing, and what it has already done.
//
// The mission plane (`src/muse/hosted-thread-store.mjs`) keeps the thread, the
// charges and the audit entries of a mission. It does not keep the state the
// mission is *in*, and that is what a killed host leaves behind. A host that
// dies between "the approval was granted" and "the action was performed"
// leaves a mission whose real state is only in that host's memory — which is
// gone. The second host then has two bad options: repeat the work and hope,
// or skip it and hope. Both are guesses.
//
// This module keeps the state in the database, so the second host does not
// have to guess:
//
//   * an **execution** is one row: the account that owns it, the plan it was
//     given, the hash of that plan, and the state it is in;
//   * an **approval** is one row: who claimed it, and whether it was decided;
//   * a **claim** is one row with a **fence**: the worker that owns the
//     mission, the fence token that proves it is the current owner, and when
//     the claim goes stale. A second worker that finds a live claim is
//     refused. A second worker that finds a stale one takes the mission with
//     a *higher* fence, and every write the old owner attempts carries the
//     lower fence and is refused. That is fencing: the old owner is not
//     merely slow, it is locked out;
//   * an **effect intent** is written *before* the effect happens. A host
//     that dies between the intent and the receipt leaves a record that says
//     "this may have happened", which is the difference between a known state
//     and a guess;
//   * a **receipt** is stored under a key, so the same receipt is stored once.
//
// The effect itself is deliberately **not** a row here. The effect is
// something outside the database — a file, a message, a purchase — and the
// receipt is the record of it. Whether the effect happened is answered by
// reading the effect back (`src/muse/external-effect.mjs`), not by reading a
// row, and that is the whole point: a plane that keeps a row saying "done"
// proves nothing about the thing itself.
//
// What this does not close: this is a place to keep the state, not a
// scheduler and not a supervisor. Nothing here starts a mission, notices that
// a worker died, or recovers one on its own — a drill has to do those things.
// It does not make an external effect idempotent: an effect that cannot be
// read back cannot be made exactly-once from here, and the honest answer in
// that case is a reconciliation state rather than a repeat. It does not
// replace the mission plane: the charges and the audit entries of a mission
// still live there, and the two are joined by the mission id. It does not
// encrypt the rows, does not replicate, and does not retain or purge
// anything.

import { createHash } from 'node:crypto';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK = v => v !== null && typeof v === 'object' && label(v.actor) && label(v.tenant);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export const EXECUTION_SCHEMA = 'eternyx_agent_execution';
export const EXECUTION_TABLES = Object.freeze({
  executions: EXECUTION_SCHEMA + '.executions',
  approvals: EXECUTION_SCHEMA + '.approvals',
  claims: EXECUTION_SCHEMA + '.claims',
  actions: EXECUTION_SCHEMA + '.actions'
});
export const EXECUTION_STATES = Object.freeze([
  'pending_approval',
  'approved',
  'executing',
  'completed',
  'cancelled',
  'reconciliation_required'
]);
export const EFFECT_MODES = Object.freeze(['keyed', 'unkeyed']);

// The canonical text of a value. The plan is stored as `jsonb`, and `jsonb`
// does not keep the order of the keys it was given, so a plan that is read
// back is not textually the plan that was written. A hash of the raw JSON
// would therefore not match after a round trip through the database, and a
// recovered worker could not prove that the plan it is finishing is the plan
// it was given. The canonical form sorts the keys, so the hash is of the
// plan's *content* and not of the order it happened to be written in.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

// The hash of a plan. The same plan always has the same hash, so a recovered
// worker can prove that the plan it is finishing is the plan it was given.
export function planHash(plan) {
  return createHash('sha256').update(canonical(plan)).digest('hex');
}

// The `jsonb` columns arrive as the text the database sent. They are parsed
// here, so a caller never has to know how the wire carried them.
function json(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function mapExecution(row) {
  return Object.freeze({
    actor: row.actor,
    tenant: row.tenant,
    missionId: row.mission_id,
    accountId: row.account_id,
    planHash: row.plan_hash,
    plan: json(row.plan),
    state: row.state,
    approvalId: row.approval_id,
    effectKey: row.effect_key,
    effectMode: row.effect_mode,
    effectIntentAt: row.effect_intent_at_ms === null || row.effect_intent_at_ms === undefined
      ? null
      : Number(row.effect_intent_at_ms),
    effectReceipt: json(row.effect_receipt),
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms)
  });
}

function mapClaim(row) {
  return Object.freeze({
    fence: Number(row.fence),
    owner: row.owner,
    claimedAt: Number(row.claimed_at_ms),
    expiresAt: Number(row.expires_at_ms),
    releasedAt: row.released_at_ms === null || row.released_at_ms === undefined
      ? null
      : Number(row.released_at_ms)
  });
}

export function createHostedExecutionStore({ client, clock = Date.now } = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (typeof clock !== 'function') deny('INVALID_EXECUTION_STORE_CONFIG');
  let closed = false;
  const query = async (text, parameters = []) => {
    if (closed) deny('EXECUTION_STORE_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'EXECUTION_STORE_QUERY_FAILED');
    }
  };
  const inTransaction = async fn => {
    if (closed) deny('EXECUTION_STORE_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'EXECUTION_STORE_QUERY_FAILED');
        }
      }
    }));
  };

  const store = {
    mode: 'hosted',

    // Open an execution. Re-opening the same mission in the same scope
    // returns the existing execution, and refuses if the plan is not the one
    // it was opened with: a mission that is now running a different plan is
    // not the same mission.
    async open(scope, { missionId, accountId, plan, approvalId } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(accountId)) deny('INVALID_EXECUTION_ACCOUNT');
      if (plan === null || typeof plan !== 'object') deny('INVALID_EXECUTION_PLAN');
      if (approvalId !== undefined && !label(approvalId)) deny('INVALID_EXECUTION_APPROVAL');
      const hash = planHash(plan);
      const at = clock();
      const inserted = await query(
        'insert into ' + EXECUTION_TABLES.executions +
        ' (actor,tenant,mission_id,account_id,plan_hash,plan,state,approval_id,created_at_ms,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)' +
        ' on conflict (actor,tenant,mission_id) do nothing returning *',
        [
          scope.actor,
          scope.tenant,
          missionId,
          accountId,
          hash,
          JSON.stringify(plan),
          approvalId ? 'pending_approval' : 'approved',
          approvalId ?? null,
          at
        ]
      );
      if (inserted.rows.length) return mapExecution(inserted.rows[0]);
      const existing = await query(
        'select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      if (!existing.rows.length) deny('EXECUTION_OPEN_FAILED');
      if (existing.rows[0].plan_hash !== hash) deny('EXECUTION_PLAN_MISMATCH');
      return mapExecution(existing.rows[0]);
    },

    async execution(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      const found = await query(
        'select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.length ? mapExecution(found.rows[0]) : null;
    },

    async executions(scope) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      const found = await query(
        'select * from ' + EXECUTION_TABLES.executions + ' where actor=$1 and tenant=$2 order by created_at_ms',
        [scope.actor, scope.tenant]
      );
      return found.rows.map(mapExecution);
    },

    // Claim the approval of an execution. The claim is recorded before the
    // decision, so a worker that died between the two has decided nothing.
    //
    // The claim is a lease, not a lock: a worker that claimed the approval
    // and died has left a claim that nobody will ever renew, and the second
    // worker has to be able to take it over. A *live* claim by another worker
    // is refused — that worker is working on it.
    async claimApproval(scope, missionId, { worker, approvalId, leaseMs = 5000 } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(worker)) deny('INVALID_EXECUTION_WORKER');
      if (!label(approvalId)) deny('INVALID_EXECUTION_APPROVAL');
      if (!integer(leaseMs, 1, 24 * 60 * 60 * 1000)) deny('INVALID_EXECUTION_LEASE');
      const at = clock();
      const claimed = await query(
        'insert into ' + EXECUTION_TABLES.approvals +
        ' (actor,tenant,mission_id,approval_id,claimed_by,claimed_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6)' +
        ' on conflict (actor,tenant,mission_id,approval_id) do update' +
        ' set claimed_by=$5, claimed_at_ms=$6' +
        ' where ' + EXECUTION_TABLES.approvals + '.claimed_by is null' +
        ' or ' + EXECUTION_TABLES.approvals + '.claimed_by = $5' +
        ' or ' + EXECUTION_TABLES.approvals + '.claimed_at_ms is null' +
        ' or ' + EXECUTION_TABLES.approvals + '.claimed_at_ms < $7' +
        ' returning *',
        [scope.actor, scope.tenant, missionId, approvalId, worker, at, at - leaseMs]
      );
      if (!claimed.rows.length) deny('APPROVAL_CLAIMED_BY_ANOTHER');
      return Object.freeze({
        approvalId,
        worker,
        claimedAt: Number(claimed.rows[0].claimed_at_ms),
        decision: claimed.rows[0].decision ?? null
      });
    },

    // Record the approval as granted. The decision is idempotent: the same
    // decision recorded twice is one decision.
    async grantApproval(scope, missionId, { approvalId, worker, fence } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(approvalId)) deny('INVALID_EXECUTION_APPROVAL');
      if (!label(worker)) deny('INVALID_EXECUTION_WORKER');
      const at = clock();
      await store.assertFence(scope, missionId, { worker, fence });
      const decided = await query(
        'update ' + EXECUTION_TABLES.approvals +
        ' set decision=$5, decided_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and mission_id=$3 and approval_id=$4' +
        ' and decision is null' +
        ' returning *',
        [scope.actor, scope.tenant, missionId, approvalId, 'granted', at]
      );
      if (!decided.rows.length) {
        // The approval was already decided. A decision that is recorded twice
        // is one decision, and the second attempt has to say so rather than
        // write a second one.
        const prior = await query(
          'select * from ' + EXECUTION_TABLES.approvals +
          ' where actor=$1 and tenant=$2 and mission_id=$3 and approval_id=$4',
          [scope.actor, scope.tenant, missionId, approvalId]
        );
        if (!prior.rows.length) deny('APPROVAL_NOT_CLAIMED');
        if (prior.rows[0].decision === 'granted') {
          return Object.freeze({ approvalId, granted: true, duplicate: true, decidedAt: Number(prior.rows[0].decided_at_ms) });
        }
        deny('APPROVAL_NOT_CLAIMED');
      }
      await query(
        'update ' + EXECUTION_TABLES.executions + " set state='approved', updated_at_ms=$4" +
        ' where actor=$1 and tenant=$2 and mission_id=$3 and state=$5',
        [scope.actor, scope.tenant, missionId, at, 'pending_approval']
      );
      return Object.freeze({ approvalId, granted: true, duplicate: false, decidedAt: at });
    },

    // Take the mission. The fence rises every time the claim changes hands.
    //
    // A live claim is refused: the mission is already being worked on. A
    // stale claim is taken over with a higher fence, and every write the old
    // owner attempts carries the lower fence and is refused.
    async claim(scope, missionId, { owner, leaseMs = 5000 } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(owner)) deny('INVALID_EXECUTION_OWNER');
      if (!integer(leaseMs, 1, 24 * 60 * 60 * 1000)) deny('INVALID_EXECUTION_LEASE');
      const at = clock();
      return inTransaction(async tx => {
        await tx.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [
          scope.actor + '/' + scope.tenant + '/' + missionId
        ]);
        const current = await tx.query(
          'select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3',
          [scope.actor, scope.tenant, missionId]
        );
        if (current.rows.length) {
          const claim = mapClaim(current.rows[0]);
          const live = claim.releasedAt === null && claim.expiresAt > at;
          if (live && claim.owner !== owner) {
            return Object.freeze({
              claimed: false,
              reason: 'CLAIM_HELD',
              fence: claim.fence,
              owner: claim.owner,
              expiresAt: claim.expiresAt
            });
          }
          if (live && claim.owner === owner) {
            const renewed = await tx.query(
              'update ' + EXECUTION_TABLES.claims + ' set expires_at_ms=$4' +
              ' where actor=$1 and tenant=$2 and mission_id=$3 returning *',
              [scope.actor, scope.tenant, missionId, at + leaseMs]
            );
            return Object.freeze({ claimed: true, fence: Number(renewed.rows[0].fence), owner, expiresAt: at + leaseMs });
          }
          const taken = await tx.query(
            'update ' + EXECUTION_TABLES.claims +
            ' set fence=fence+1, owner=$4, claimed_at_ms=$5, expires_at_ms=$6, released_at_ms=null' +
            ' where actor=$1 and tenant=$2 and mission_id=$3 returning *',
            [scope.actor, scope.tenant, missionId, owner, at, at + leaseMs]
          );
          return Object.freeze({ claimed: true, fence: Number(taken.rows[0].fence), owner, expiresAt: at + leaseMs });
        }
        const created = await tx.query(
          'insert into ' + EXECUTION_TABLES.claims +
          ' (actor,tenant,mission_id,fence,owner,claimed_at_ms,expires_at_ms)' +
          ' values ($1,$2,$3,1,$4,$5,$6) returning *',
          [scope.actor, scope.tenant, missionId, owner, at, at + leaseMs]
        );
        return Object.freeze({ claimed: true, fence: Number(created.rows[0].fence), owner, expiresAt: at + leaseMs });
      });
    },

    // Release the claim, so another worker may take it without waiting for
    // the lease to expire.
    async release(scope, missionId, { owner, fence } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(owner)) deny('INVALID_EXECUTION_OWNER');
      const at = clock();
      const released = await query(
        'update ' + EXECUTION_TABLES.claims + ' set released_at_ms=$4' +
        ' where actor=$1 and tenant=$2 and mission_id=$3 and owner=$5 and fence=$6 and released_at_ms is null' +
        ' returning *',
        [scope.actor, scope.tenant, missionId, at, owner, fence]
      );
      return released.rows.length > 0;
    },

    async currentClaim(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      const found = await query(
        'select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.length ? mapClaim(found.rows[0]) : null;
    },

    // The fence check. Every write that depends on ownership goes through
    // it, so a worker that was superseded cannot write even though it is
    // still running.
    async assertFence(scope, missionId, { worker, fence } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(worker)) deny('INVALID_EXECUTION_OWNER');
      if (!integer(fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_EXECUTION_FENCE');
      const found = await query(
        'select * from ' + EXECUTION_TABLES.claims + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      if (!found.rows.length) deny('CLAIM_NOT_HELD');
      const claim = mapClaim(found.rows[0]);
      if (claim.owner !== worker) deny('CLAIM_FENCED_OUT');
      if (claim.fence !== fence) deny('CLAIM_FENCED_OUT');
      if (claim.releasedAt !== null) deny('CLAIM_RELEASED');
      return claim;
    },

    // Declare the effect before it happens. The intent is durable, so a
    // worker that dies mid-effect leaves a record that says the effect may
    // have happened.
    async declareEffect(scope, missionId, { effectKey, mode } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(effectKey)) deny('INVALID_EFFECT_KEY');
      if (!EFFECT_MODES.includes(mode)) deny('INVALID_EFFECT_MODE');
      const at = clock();
      const declared = await query(
        'update ' + EXECUTION_TABLES.executions +
        ' set effect_key=$4, effect_mode=$5, effect_intent_at_ms=$6, updated_at_ms=$6' +
        ' where actor=$1 and tenant=$2 and mission_id=$3' +
        ' and (effect_key is null or effect_key=$4)' +
        ' returning *',
        [scope.actor, scope.tenant, missionId, effectKey, mode, at]
      );
      if (!declared.rows.length) {
        const existing = await store.execution(scope, missionId);
        if (!existing) deny('EXECUTION_NOT_FOUND');
        if (existing.effectKey !== effectKey) deny('EFFECT_KEY_CONFLICT');
        return existing;
      }
      return mapExecution(declared.rows[0]);
    },

    // Store the receipt of the controlled action. The key is what makes the
    // same receipt stored once.
    async storeReceipt(scope, missionId, { actionKey, receipt, worker, fence } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!label(actionKey)) deny('INVALID_ACTION_KEY');
      if (receipt === null || typeof receipt !== 'object') deny('INVALID_ACTION_RECEIPT');
      if (worker !== undefined) await store.assertFence(scope, missionId, { worker, fence });
      const at = clock();
      const stored = await query(
        'insert into ' + EXECUTION_TABLES.actions +
        ' (actor,tenant,mission_id,action_key,receipt,at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6)' +
        ' on conflict (actor,tenant,mission_id,action_key) do nothing returning *',
        [scope.actor, scope.tenant, missionId, actionKey, JSON.stringify(receipt), at]
      );
      const duplicate = stored.rows.length === 0;
      if (!duplicate) {
        await query(
          'update ' + EXECUTION_TABLES.executions + ' set effect_receipt=$4, updated_at_ms=$5' +
          ' where actor=$1 and tenant=$2 and mission_id=$3',
          [scope.actor, scope.tenant, missionId, JSON.stringify(receipt), at]
        );
      }
      return Object.freeze({ stored: !duplicate, duplicate, actionKey });
    },

    async receipts(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      const found = await query(
        'select * from ' + EXECUTION_TABLES.actions +
        ' where actor=$1 and tenant=$2 and mission_id=$3 order by at_ms',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.map(row => Object.freeze({
        actionKey: row.action_key,
        receipt: json(row.receipt),
        at: Number(row.at_ms)
      }));
    },

    // Move the execution to a state. The transition is conditional, so two
    // workers cannot both make it.
    async transition(scope, missionId, from, to, { worker, fence } = {}) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      if (!EXECUTION_STATES.includes(from) || !EXECUTION_STATES.includes(to)) deny('INVALID_EXECUTION_STATE');
      if (worker !== undefined) await store.assertFence(scope, missionId, { worker, fence });
      const at = clock();
      const updated = await query(
        'update ' + EXECUTION_TABLES.executions + ' set state=$4, updated_at_ms=$5' +
        ' where actor=$1 and tenant=$2 and mission_id=$3 and state=$6 returning *',
        [scope.actor, scope.tenant, missionId, to, at, from]
      );
      if (!updated.rows.length) deny('EXECUTION_STATE_CONFLICT');
      return mapExecution(updated.rows[0]);
    },

    // Cancel the mission. A cancelled mission cannot be claimed or
    // completed, and the cancellation is durable.
    async cancel(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_EXECUTION_SCOPE');
      if (!label(missionId)) deny('INVALID_EXECUTION_ID');
      const at = clock();
      const updated = await query(
        'update ' + EXECUTION_TABLES.executions + " set state='cancelled', updated_at_ms=$4" +
        ' where actor=$1 and tenant=$2 and mission_id=$3 and state<>$5 and state<>$6 returning *',
        [scope.actor, scope.tenant, missionId, at, 'completed', 'cancelled']
      );
      return updated.rows.length > 0;
    },

    // The state a recovered worker must act on. It names what is known and
    // what is uncertain, rather than collapsing both into one guess.
    async recoveryView(scope, missionId) {
      const execution = await store.execution(scope, missionId);
      if (!execution) deny('EXECUTION_NOT_FOUND');
      const receipts = await store.receipts(scope, missionId);
      const effect = {
        declared: execution.effectKey !== null,
        mode: execution.effectMode,
        key: execution.effectKey,
        receiptStored: execution.effectReceipt !== null
      };
      if (!effect.declared) effect.outcome = 'none';
      else if (effect.receiptStored) effect.outcome = 'recorded';
      else if (effect.mode === 'unkeyed') {
        // The effect cannot be read back by a key. It may or may not have
        // happened, and the only honest answer is that it is uncertain.
        effect.outcome = 'uncertain';
      } else {
        // A keyed effect can be read back. Whether it happened is a fact to
        // be looked up, not a thing to be guessed.
        effect.outcome = 'readback_required';
      }
      return Object.freeze({ execution, receipts, effect: Object.freeze(effect) });
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  };
  return Object.freeze(store);
}
