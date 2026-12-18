// The hosted mission plane.
//
// The Muse thread store is one SQLite file on one machine. That is a
// conversation's source of truth only while the machine is on and the file is
// there: a process that stops, a host that fails and a second host that wants
// to read the same thread all find nothing. The mission id, the approvals, the
// receipts, the costs and the audit trail of a mission could not be joined
// back to each other at all, because they were never written anywhere that
// two hosts could both reach.
//
// This module is that place. It keeps the same thread — the same scope, the
// same contiguous sequence, the same hash chain — in a hosted PostgreSQL, and
// it adds the join: one mission id carries the thread, the evidence, the
// charges and the audit entries, so a mission can be read back from a second
// host and can be reconciled with the money it spent.
//
// The rules the plane keeps:
//
//   * Scope-bound. Every read and write names an actor and a tenant, and a
//     turn written in one scope is invisible in another.
//   * Ordered. A turn is appended with the next sequence number of its
//     mission, under a transaction and an advisory lock, so two hosts
//     appending at once cannot claim the same number.
//   * Hash-chained. Each turn commits to its predecessor with the same rule
//     the local store uses, and `verify` recomputes the chain from the stored
//     bodies. A row that was edited is visible, not merely improbable.
//   * Idempotent where it must be. A charge carries the caller's key and a
//     unique constraint on it, so the same work replayed charges the mission
//     once. An audit entry carries an idempotency key for the same reason.
//
// What this does not close: this is a plane of record, not a deployment. It
// does not make a process restartable by itself — a drill still has to run the
// agent, stop it, and read the same mission back from a second host. It does
// not encrypt the rows at rest, it has no retention or purge policy for a
// mission a person asked to be forgotten, it does not replicate, and it does
// not make a single writer into many: two writers are safe for the chain and
// the charge key, but the ordering of two different kinds of write is still
// decided by the database's own clock.

import { canonicalTurnBody, turnChainHash } from './thread-store.mjs';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK = v => v !== null && typeof v === 'object' && label(v.actor) && label(v.tenant);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const GENESIS = 'GENESIS';

export const MISSION_SCHEMA = 'eternyx_agent_mission';
export const MISSION_TABLES = Object.freeze({
  missions: MISSION_SCHEMA + '.missions',
  turns: MISSION_SCHEMA + '.turns',
  charges: MISSION_SCHEMA + '.charges',
  audit: MISSION_SCHEMA + '.audit_entries'
});
export const THREAD_STATUS = Object.freeze(['open', 'running', 'waiting', 'done', 'failed']);
export const TURN_ROLES = Object.freeze(['user', 'agent', 'system', 'tool']);
export const TURN_KINDS = Object.freeze(['goal', 'expectation', 'plan', 'tool', 'outcome', 'notice', 'failure']);
export const MAX_TURN_BODY_BYTES = 65536;

function mapMission(row) {
  return Object.freeze({
    missionId: row.mission_id,
    threadId: row.thread_id,
    actor: row.actor,
    tenant: row.tenant,
    title: row.title,
    objective: row.objective,
    status: row.status,
    createdAt: Number(row.created_at_ms),
    updatedAt: Number(row.updated_at_ms)
  });
}

function mapTurn(row) {
  return Object.freeze({
    seq: Number(row.seq),
    role: row.role,
    kind: row.kind,
    body: JSON.parse(row.body),
    hash: row.hash,
    prevHash: row.prev_hash,
    at: Number(row.at_ms)
  });
}

// The store, over a connection that is already open. The connection is a
// parameter so that the mapping between intent and statement can be checked
// without a database.
export function createHostedThreadStore({ client, clock = Date.now } = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (typeof clock !== 'function') deny('INVALID_THREAD_STORE_CONFIG');
  let closed = false;
  const query = async (text, parameters = []) => {
    if (closed) deny('THREAD_STORE_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'THREAD_STORE_QUERY_FAILED');
    }
  };
  const inTransaction = async fn => {
    if (closed) deny('THREAD_STORE_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'THREAD_STORE_QUERY_FAILED');
        }
      }
    }));
  };

  const store = {
    mode: 'hosted',

    // Open a thread. Re-opening the same id in the same scope returns the
    // existing mission unchanged, so a retried intake cannot fork the
    // history. The mission id is the thread id unless the caller names one:
    // the mission id is the join, and the thread id is the name the person
    // knows the mission by.
    async openThread(scope, input) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (input === null || typeof input !== 'object') deny('INVALID_THREAD');
      const threadId = input.threadId;
      const missionId = input.missionId === undefined ? threadId : input.missionId;
      if (!label(threadId) || !label(missionId)) deny('INVALID_THREAD');
      if (typeof input.title !== 'string' || input.title.trim().length === 0 || input.title.length > 200) deny('INVALID_THREAD');
      if (typeof input.objective !== 'string' || input.objective.trim().length === 0 || input.objective.length > 2000 || !input.objective.isWellFormed()) deny('INVALID_THREAD');
      const prior = await query(
        'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      if (prior.rows.length) return mapMission(prior.rows[0]);
      const at = clock();
      const created = await query(
        'insert into ' + MISSION_TABLES.missions +
        ' (actor,tenant,mission_id,thread_id,title,objective,status,created_at_ms,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7,$8,$8)' +
        ' on conflict (actor,tenant,mission_id) do nothing' +
        ' returning *',
        [scope.actor, scope.tenant, missionId, threadId, input.title.trim(), input.objective.trim(), 'open', at]
      );
      if (!created.rows.length) {
        const again = await query(
          'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and mission_id=$3',
          [scope.actor, scope.tenant, missionId]
        );
        if (!again.rows.length) deny('MISSION_OPEN_FAILED');
        return mapMission(again.rows[0]);
      }
      return mapMission(created.rows[0]);
    },

    async thread(scope, threadId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId)) deny('INVALID_THREAD_ID');
      const found = await query(
        'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and thread_id=$3 order by updated_at_ms desc limit 1',
        [scope.actor, scope.tenant, threadId]
      );
      return found.rows.length ? mapMission(found.rows[0]) : null;
    },

    async threads(scope) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      const found = await query(
        'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 order by updated_at_ms desc, mission_id',
        [scope.actor, scope.tenant]
      );
      return found.rows.map(mapMission);
    },

    // The mission behind a thread id, and the missions of a scope.
    async mission(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      const found = await query(
        'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and mission_id=$3',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.length ? mapMission(found.rows[0]) : null;
    },

    async missions(scope) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      const found = await query(
        'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 order by updated_at_ms desc, mission_id',
        [scope.actor, scope.tenant]
      );
      return found.rows.map(mapMission);
    },

    // Compare-and-set a status. Claiming a waiting mission is a single
    // conditional statement, so two resumes that race cannot both win.
    async transition(scope, threadId, from, to) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId) || !THREAD_STATUS.includes(from) || !THREAD_STATUS.includes(to)) deny('INVALID_THREAD_STATUS');
      const current = await store.thread(scope, threadId);
      if (!current) deny('THREAD_NOT_FOUND');
      if (current.status !== from) deny('THREAD_STATE_CONFLICT');
      const at = clock();
      const updated = await query(
        'update ' + MISSION_TABLES.missions + ' set status=$4, updated_at_ms=$5' +
        ' where actor=$1 and tenant=$2 and thread_id=$3 and status=$6' +
        ' returning *',
        [scope.actor, scope.tenant, threadId, to, at, from]
      );
      if (!updated.rows.length) deny('THREAD_STATE_CONFLICT');
      return mapMission(updated.rows[0]);
    },

    async setStatus(scope, threadId, status) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId) || !THREAD_STATUS.includes(status)) deny('INVALID_THREAD_STATUS');
      const current = await store.thread(scope, threadId);
      if (!current) deny('THREAD_NOT_FOUND');
      const at = clock();
      const updated = await query(
        'update ' + MISSION_TABLES.missions + ' set status=$4, updated_at_ms=$5 where actor=$1 and tenant=$2 and thread_id=$3 returning *',
        [scope.actor, scope.tenant, threadId, status, at]
      );
      if (!updated.rows.length) deny('THREAD_NOT_FOUND');
      return mapMission(updated.rows[0]);
    },

    // Append a turn. The sequence number and the previous hash are read and
    // written under one transaction and one advisory lock, so the chain is
    // contiguous even when two hosts append at the same moment.
    async appendTurn(scope, threadId, turn) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId)) deny('INVALID_THREAD_ID');
      if (turn === null || typeof turn !== 'object') deny('INVALID_TURN');
      if (!TURN_ROLES.includes(turn.role) || !TURN_KINDS.includes(turn.kind)) deny('INVALID_TURN');
      const body = canonicalTurnBody(turn.body);
      const bodyText = JSON.stringify(body);
      if (Buffer.byteLength(bodyText, 'utf8') > MAX_TURN_BODY_BYTES) deny('INVALID_TURN_BODY');
      const at = clock();
      if (!integer(at, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_CLOCK');
      return inTransaction(async tx => {
        await tx.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [scope.actor + '/' + scope.tenant + '/' + threadId]);
        const mission = await tx.query(
          'select * from ' + MISSION_TABLES.missions + ' where actor=$1 and tenant=$2 and thread_id=$3 order by updated_at_ms desc limit 1',
          [scope.actor, scope.tenant, threadId]
        );
        if (!mission.rows.length) deny('THREAD_NOT_FOUND');
        const missionId = mission.rows[0].mission_id;
        const last = await tx.query(
          'select seq,hash from ' + MISSION_TABLES.turns + ' where actor=$1 and tenant=$2 and mission_id=$3 order by seq desc limit 1',
          [scope.actor, scope.tenant, missionId]
        );
        const seq = last.rows.length ? Number(last.rows[0].seq) + 1 : 1;
        const prevHash = last.rows.length ? last.rows[0].hash : GENESIS;
        const hash = turnChainHash(prevHash, { role: turn.role, kind: turn.kind, at, seq, body: bodyText });
        const inserted = await tx.query(
          'insert into ' + MISSION_TABLES.turns +
          ' (actor,tenant,mission_id,thread_id,seq,role,kind,body,hash,prev_hash,at_ms)' +
          ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)' +
          ' on conflict (actor,tenant,mission_id,seq) do nothing returning seq,hash',
          [scope.actor, scope.tenant, missionId, threadId, seq, turn.role, turn.kind, bodyText, hash, prevHash, at]
        );
        if (!inserted.rows.length) deny('TURN_SEQUENCE_CONFLICT');
        await tx.query(
          'update ' + MISSION_TABLES.missions + ' set updated_at_ms=$4 where actor=$1 and tenant=$2 and mission_id=$3',
          [scope.actor, scope.tenant, missionId, at]
        );
        return Object.freeze({ seq, role: turn.role, kind: turn.kind, body, hash, prevHash, at });
      });
    },

    async turns(scope, threadId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId)) deny('INVALID_THREAD_ID');
      const mission = await store.thread(scope, threadId);
      if (!mission) deny('THREAD_NOT_FOUND');
      const found = await query(
        'select * from ' + MISSION_TABLES.turns + ' where actor=$1 and tenant=$2 and mission_id=$3 order by seq',
        [scope.actor, scope.tenant, mission.missionId]
      );
      return found.rows.map(mapTurn);
    },

    // Recompute the whole chain from the stored bodies. This is what makes the
    // history evidence instead of a transcript the store merely asserts.
    async verify(scope, threadId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(threadId)) deny('INVALID_THREAD_ID');
      const rows = await store.turns(scope, threadId);
      let prevHash = GENESIS;
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (row.seq !== index + 1) return Object.freeze({ ok: false, turns: rows.length, reason: 'SEQ_GAP' });
        if (row.prevHash !== prevHash) return Object.freeze({ ok: false, turns: rows.length, reason: 'BROKEN_LINK' });
        const expected = turnChainHash(prevHash, {
          role: row.role,
          kind: row.kind,
          at: row.at,
          seq: row.seq,
          body: JSON.stringify(canonicalTurnBody(row.body))
        });
        if (expected !== row.hash) return Object.freeze({ ok: false, turns: rows.length, reason: 'HASH_MISMATCH' });
        prevHash = row.hash;
      }
      return Object.freeze({ ok: true, turns: rows.length, head: prevHash });
    },

    // A charge against the mission. The key is the caller's, and the unique
    // constraint on it is what makes a replay charge the mission once: the
    // second call returns the first charge instead of adding one.
    //
    // The write happens inside a transaction, and the caller may hand in an
    // `interrupt` that is called after the insert and before the commit. That
    // is the only way to ask the database the question "what happens if the
    // host dies between the write and the commit", and the answer has to be
    // asked of the database rather than of a mock: the rollback is the
    // database's, not the test's.
    async charge(scope, missionId, { key, micro, tool, interrupt } = {}) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      if (typeof key !== 'string' || key.length === 0 || key.length > 128) deny('INVALID_CHARGE_KEY');
      if (typeof tool !== 'string' || tool.length === 0 || tool.length > 128) deny('INVALID_CHARGE_TOOL');
      if (!Number.isSafeInteger(micro) || micro < 0) deny('INVALID_CHARGE_AMOUNT');
      const at = clock();
      return inTransaction(async tx => {
        const inserted = await tx.query(
          'insert into ' + MISSION_TABLES.charges +
          ' (actor,tenant,mission_id,charge_key,tool,micro,at_ms)' +
          ' values ($1,$2,$3,$4,$5,$6,$7)' +
          ' on conflict (actor,tenant,mission_id,charge_key) do nothing returning id,micro',
          [scope.actor, scope.tenant, missionId, key, tool, micro, at]
        );
        if (typeof interrupt === 'function') await interrupt({ inserted: inserted.rows.length });
        if (inserted.rows.length) {
          return Object.freeze({ charged: true, missionId, key, micro, tool });
        }
        const existing = await tx.query(
          'select * from ' + MISSION_TABLES.charges + ' where actor=$1 and tenant=$2 and mission_id=$3 and charge_key=$4',
          [scope.actor, scope.tenant, missionId, key]
        );
        if (!existing.rows.length) deny('CHARGE_LOST');
        return Object.freeze({
          charged: false,
          missionId,
          key,
          micro: Number(existing.rows[0].micro),
          tool: existing.rows[0].tool
        });
      });
    },

    async charges(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      const found = await query(
        'select * from ' + MISSION_TABLES.charges + ' where actor=$1 and tenant=$2 and mission_id=$3 order by id',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.map(row => Object.freeze({
        key: row.charge_key,
        tool: row.tool,
        micro: Number(row.micro),
        at: Number(row.at_ms)
      }));
    },

    async chargedMicro(scope, missionId) {
      const charges = await store.charges(scope, missionId);
      return charges.reduce((total, charge) => total + charge.micro, 0);
    },

    // An audit entry, with its own chain. The idempotency key is what keeps a
    // replayed decision from being recorded twice.
    //
    // As with the charge, the caller may hand in an `interrupt` that is
    // called after the insert and before the commit, so the drill can ask the
    // database what a host that dies mid-audit leaves behind.
    async audit(scope, missionId, { event, data, key, interrupt } = {}) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      if (typeof event !== 'string' || event.length === 0 || event.length > 64) deny('INVALID_AUDIT_EVENT');
      if (typeof key !== 'string' || key.length === 0 || key.length > 128) deny('INVALID_AUDIT_KEY');
      const payload = canonicalTurnBody(data === undefined ? {} : data);
      const dataText = JSON.stringify(payload);
      const at = clock();
      return inTransaction(async tx => {
        await tx.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [scope.actor + '/' + scope.tenant + '/' + missionId]);
        const prior = await tx.query(
          'select seq,hash,event,data from ' + MISSION_TABLES.audit + ' where actor=$1 and tenant=$2 and mission_id=$3 and idem_key=$4',
          [scope.actor, scope.tenant, missionId, key]
        );
        if (prior.rows.length) {
          return Object.freeze({
            recorded: false,
            duplicate: true,
            missionId,
            key,
            seq: Number(prior.rows[0].seq),
            hash: prior.rows[0].hash
          });
        }
        const last = await tx.query(
          'select seq,hash from ' + MISSION_TABLES.audit + ' where actor=$1 and tenant=$2 and mission_id=$3 order by seq desc limit 1',
          [scope.actor, scope.tenant, missionId]
        );
        const seq = last.rows.length ? Number(last.rows[0].seq) + 1 : 1;
        const prevHash = last.rows.length ? last.rows[0].hash : GENESIS;
        const hash = turnChainHash(prevHash, { role: 'system', kind: 'notice', at, seq, body: dataText });
        const inserted = await tx.query(
          'insert into ' + MISSION_TABLES.audit +
          ' (actor,tenant,mission_id,seq,event,idem_key,data,hash,prev_hash,at_ms)' +
          ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)' +
          ' on conflict (actor,tenant,mission_id,idem_key) do nothing returning seq,hash',
          [scope.actor, scope.tenant, missionId, seq, event, key, dataText, hash, prevHash, at]
        );
        if (typeof interrupt === 'function') await interrupt({ inserted: inserted.rows.length });
        if (!inserted.rows.length) deny('AUDIT_CONFLICT');
        return Object.freeze({ recorded: true, duplicate: false, missionId, key, seq, hash });
      });
    },

    async auditEntries(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      const found = await query(
        'select * from ' + MISSION_TABLES.audit + ' where actor=$1 and tenant=$2 and mission_id=$3 order by seq',
        [scope.actor, scope.tenant, missionId]
      );
      return found.rows.map(row => Object.freeze({
        seq: Number(row.seq),
        event: row.event,
        key: row.idem_key,
        data: JSON.parse(row.data),
        hash: row.hash,
        prevHash: row.prev_hash,
        at: Number(row.at_ms)
      }));
    },

    async verifyAudit(scope, missionId) {
      if (!scopeOK(scope)) deny('INVALID_THREAD_SCOPE');
      if (!label(missionId)) deny('INVALID_MISSION_ID');
      const rows = await store.auditEntries(scope, missionId);
      let prevHash = GENESIS;
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (row.seq !== index + 1) return Object.freeze({ ok: false, entries: rows.length, reason: 'SEQ_GAP' });
        if (row.prevHash !== prevHash) return Object.freeze({ ok: false, entries: rows.length, reason: 'BROKEN_LINK' });
        const expected = turnChainHash(prevHash, {
          role: 'system',
          kind: 'notice',
          at: row.at,
          seq: row.seq,
          body: JSON.stringify(canonicalTurnBody(row.data))
        });
        if (expected !== row.hash) return Object.freeze({ ok: false, entries: rows.length, reason: 'HASH_MISMATCH' });
        prevHash = row.hash;
      }
      return Object.freeze({ ok: true, entries: rows.length, head: prevHash });
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  };
  return Object.freeze(store);
}
