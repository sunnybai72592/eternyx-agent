// The hosted personal memory plane.
//
// The local memory (`src/muse/memory.mjs`) is one SQLite file on one machine.
// It holds two different kinds of record, and the difference matters:
//
//   profile    current facts about the user ("timezone = Asia/Kolkata"). A
//              profile is mutable by nature: a fact can change, so it is
//              stored as a current value with its source and update time.
//
//   episodes   what a past run actually did. Each episode is append-only and
//              hash-chained, so recall is a claim about a record rather than a
//              paraphrase.
//
// This module is that same memory in a place two hosts can both reach. It
// keeps the *model* identical to the local store — the same canonical body,
// the same hash rule, the same deterministic lexical recall — so an episode
// written here verifies under the local store's rule too, and the two do not
// become two different memories.
//
// The rules the plane keeps:
//
//   * Account-bound. The store is created *for* one account, and the account
//     is bound to it rather than passed in with each call. A memory belongs
//     to a *person*, not to a tenant: two accounts in the same tenant do not
//     share a profile, and one account's episode is not another's to read.
//     The caller chooses the scope of the thread; it does not choose whose
//     memory it is reading.
//
//   * Ordered and contiguous. An episode takes the next sequence number of
//     its account's chain, under a transaction and an advisory lock, so two
//     hosts appending at once cannot claim the same number and a missing
//     episode is a gap rather than a shorter list.
//
//   * Hash-chained. Each episode commits to its predecessor with the same
//     rule the local store uses, and `verify` recomputes the chain from the
//     stored bodies. A row that was edited is visible, not merely improbable.
//
//   * Deterministic recall. The same stems, the same basis-point scoring and
//     the same tie-breaks as the local store, so the same query over the same
//     episodes always produces the same order.
//
//   * Bounded. The same profile and episode ceilings as the local store, so a
//     memory cannot grow without limit.
//
// What this does not close: this is a place to keep the memory, not the thing
// that remembers. Nothing here decides what is worth remembering — the
// orchestrator decides that, and the decision itself is not recorded here.
// It does not encrypt the rows at rest, it has no retention or purge policy
// for a person who asked to be forgotten, and it does not replicate. The
// recall it supports is lexical and deterministic, so a paraphrase of a past
// objective may not be found by it; a semantic projection is a later slice.
// It does not make the local store and this one interchangeable: the two
// share the canonical body and the hash rule, but the local file is still the
// local file. And memory is context, never authority: a fact read back here
// cannot define a tool, widen a scope or stand in for an approval.

import { randomUUID } from 'node:crypto';
import {
  MEMORY_GENESIS,
  canonicalMemoryBody,
  memoryEpisodeHash,
  memoryStems
} from './memory-chain.mjs';

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v =>
  v !== null && typeof v === 'object' &&
  label(v.actor) && label(v.tenant);
const capability = v => typeof v === 'string' && /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){1,4}$/.test(v);
const PROFILE_KEY = /^[a-z][a-z0-9_.-]{0,63}$/;

export const MEMORY_SCHEMA = 'eternyx_agent_memory';
export const MEMORY_TABLES = Object.freeze({
  profiles: MEMORY_SCHEMA + '.profiles',
  episodes: MEMORY_SCHEMA + '.episodes'
});
export const MAX_PROFILE = 64;
export const MAX_EPISODES = 512;

function plainText(v, max) {
  return typeof v === 'string' && v.length <= max && v.isWellFormed() && !v.includes('\0');
}
function nonEmptyText(v, max) {
  return plainText(v, max) && v.trim().length > 0;
}

function mapProfile(row) {
  return Object.freeze({
    key: row.key,
    value: row.value,
    source: row.source,
    updatedAt: Number(row.updated_at_ms)
  });
}

function mapEpisode(row) {
  const body = JSON.parse(row.body);
  return Object.freeze({
    ...body,
    episodeId: row.episode_id,
    seq: Number(row.seq),
    at: Number(row.at_ms),
    hash: row.hash,
    prevHash: row.prev_hash
  });
}

// The `jsonb` column arrives as the text the database sent. It is parsed here,
// so a caller never has to know how the wire carried it.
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

// The store, over a connection that is already open. The connection is a
// parameter so that the mapping between intent and statement can be checked
// without a database.
//
// The account is bound here, not passed in with each call. A caller that
// could name the account would be able to read another person's memory, so
// the account comes from the session the server already resolved and the
// store refuses to exist without one.
export function createHostedMemoryStore({ client, accountId, clock = Date.now } = {}) {
  if (!client) deny('CONNECTION_REQUIRED');
  if (!label(accountId)) deny('INVALID_MEMORY_ACCOUNT');
  if (typeof clock !== 'function') deny('INVALID_MEMORY_STORE_CONFIG');
  let closed = false;
  const query = async (text, parameters = []) => {
    if (closed) deny('MEMORY_STORE_CLOSED');
    try {
      return await client.query(text, parameters);
    } catch (error) {
      deny(error && typeof error.message === 'string' ? error.message : 'MEMORY_STORE_QUERY_FAILED');
    }
  };
  const inTransaction = async fn => {
    if (closed) deny('MEMORY_STORE_CLOSED');
    return client.transaction(async tx => fn({
      query: async (text, parameters = []) => {
        try {
          return await tx.query(text, parameters);
        } catch (error) {
          deny(error && typeof error.message === 'string' ? error.message : 'MEMORY_STORE_QUERY_FAILED');
        }
      }
    }));
  };

  const count = async (table, scope) => {
    const counted = await query(
      'select count(*) as n from ' + table + ' where actor=$1 and tenant=$2 and account_id=$3',
      [scope.actor, scope.tenant, accountId]
    );
    return Number(counted.rows[0].n);
  };

  const store = {
    mode: 'hosted',
    accountId,

    // A profile fact is a current value, not history. Upserting the same key
    // replaces the value and records who said it and when.
    async setProfile(scope, input) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      if (input === null || typeof input !== 'object') deny('INVALID_PROFILE_FACT');
      const keys = Object.keys(input).sort().join(',');
      if (keys !== 'key,source,value') deny('INVALID_PROFILE_FACT');
      if (typeof input.key !== 'string' || !PROFILE_KEY.test(input.key)) deny('INVALID_PROFILE_FACT');
      if (!plainText(input.value, 2000) || !label(input.source)) deny('INVALID_PROFILE_FACT');
      const existing = await query(
        'select 1 from ' + MEMORY_TABLES.profiles +
        ' where actor=$1 and tenant=$2 and account_id=$3 and key=$4',
        [scope.actor, scope.tenant, accountId, input.key]
      );
      if (!existing.rows.length && await count(MEMORY_TABLES.profiles, scope) >= MAX_PROFILE) {
        deny('PROFILE_LIMIT_REACHED');
      }
      const at = clock();
      const written = await query(
        'insert into ' + MEMORY_TABLES.profiles +
        ' (actor,tenant,account_id,key,value,source,updated_at_ms)' +
        ' values ($1,$2,$3,$4,$5,$6,$7)' +
        ' on conflict (actor,tenant,account_id,key) do update' +
        ' set value=excluded.value, source=excluded.source, updated_at_ms=excluded.updated_at_ms' +
        ' returning *',
        [scope.actor, scope.tenant, accountId, input.key, input.value, input.source, at]
      );
      return mapProfile(written.rows[0]);
    },

    async profile(scope) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      const found = await query(
        'select * from ' + MEMORY_TABLES.profiles +
        ' where actor=$1 and tenant=$2 and account_id=$3 order by key',
        [scope.actor, scope.tenant, accountId]
      );
      return found.rows.map(mapProfile);
    },

    // Append one episode summary. The body is canonical and the row commits to
    // its predecessor, so `verify` can recompute the chain from stored bodies.
    //
    // The episode id is the caller's, so a host that retries the same write
    // records one episode and not two. A second attempt with the same id is
    // refused as a duplicate rather than appended. The id is optional: a
    // caller that does not name one gets an id of its own, which is what the
    // local store does.
    async recordEpisode(scope, input) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      if (input === null || typeof input !== 'object') deny('INVALID_EPISODE');
      const keys = Object.keys(input).sort().join(',');
      const required = 'digest,objective,outcome,status,threadId,tools';
      if (keys !== required && keys !== 'digest,episodeId,objective,outcome,status,threadId,tools') deny('INVALID_EPISODE');
      if (!label(input.threadId)) deny('INVALID_EPISODE');
      if (input.episodeId !== undefined && !label(input.episodeId)) deny('INVALID_EPISODE');
      if (!nonEmptyText(input.objective, 2000) || !nonEmptyText(input.outcome, 2000)) deny('INVALID_EPISODE');
      if (input.status !== 'done' && input.status !== 'failed') deny('INVALID_EPISODE');
      if (!Array.isArray(input.tools) || input.tools.length > 16 || !input.tools.every(capability)) deny('INVALID_EPISODE');
      if (typeof input.digest !== 'string' || !/^[0-9a-f]{0,64}$/.test(input.digest)) deny('INVALID_EPISODE');
      const episodeId = input.episodeId === undefined ? randomUUID() : input.episodeId;
      const body = JSON.stringify(canonicalMemoryBody({
        threadId: input.threadId,
        objective: input.objective,
        outcome: input.outcome,
        status: input.status,
        tools: input.tools,
        digest: input.digest
      }));
      if (Buffer.byteLength(body, 'utf8') > 65536) deny('INVALID_EPISODE');

      const prior = await query(
        'select * from ' + MEMORY_TABLES.episodes +
        ' where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4',
        [scope.actor, scope.tenant, accountId, episodeId]
      );
      if (prior.rows.length) {
        const existing = mapEpisode(prior.rows[0]);
        // The stored body is the canonical text of the episode. The same
        // episode id with a different body is not a replay, it is a different
        // episode wearing the same name, and it is refused.
        if (prior.rows[0].body !== body) deny('EPISODE_ID_REUSED');
        return Object.freeze({
          episodeId: existing.episodeId,
          seq: existing.seq,
          at: existing.at,
          hash: existing.hash,
          duplicate: true
        });
      }

      return inTransaction(async tx => {
        // The advisory lock makes the sequence number of this account's chain
        // a fact rather than a hope: two hosts appending at once cannot take
        // the same number.
        await tx.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', [
          scope.actor + '/' + scope.tenant + '/' + accountId
        ]);
        const counted = await tx.query(
          'select count(*) as n from ' + MEMORY_TABLES.episodes +
          ' where actor=$1 and tenant=$2 and account_id=$3',
          [scope.actor, scope.tenant, accountId]
        );
        if (Number(counted.rows[0].n) >= MAX_EPISODES) deny('EPISODE_LIMIT_REACHED');
        const last = await tx.query(
          'select seq,hash from ' + MEMORY_TABLES.episodes +
          ' where actor=$1 and tenant=$2 and account_id=$3 order by seq desc limit 1',
          [scope.actor, scope.tenant, accountId]
        );
        const seq = last.rows.length ? Number(last.rows[0].seq) + 1 : 1;
        const prevHash = last.rows.length ? last.rows[0].hash : MEMORY_GENESIS;
        const at = clock();
        const hash = memoryEpisodeHash(prevHash, { seq, episodeId, at, body });
        await tx.query(
          'insert into ' + MEMORY_TABLES.episodes +
          ' (actor,tenant,account_id,seq,episode_id,thread_id,objective,outcome,status,tools,digest,body,hash,prev_hash,at_ms)' +
          ' values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
          [
            scope.actor, scope.tenant, accountId, seq, episodeId,
            input.threadId, input.objective, input.outcome, input.status,
            JSON.stringify(input.tools), input.digest, body, hash, prevHash, at
          ]
        );
        return Object.freeze({
          episodeId,
          seq,
          at,
          hash,
          duplicate: false
        });
      });
    },

    async episodes(scope, { limit = 32 } = {}) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      if (!integer(limit, 1, 256)) deny('INVALID_MEMORY_QUERY');
      const found = await query(
        'select * from ' + MEMORY_TABLES.episodes +
        ' where actor=$1 and tenant=$2 and account_id=$3 order by seq desc limit $4',
        [scope.actor, scope.tenant, accountId, limit]
      );
      return found.rows.map(mapEpisode);
    },

    // Deterministic recall. Each episode is scored by the overlap of its own
    // stems with the query's stems, in integer basis points. Ties break on
    // recency, then on sequence, so the order never depends on map iteration.
    async recall(scope, { objective, limit = 5, profileLimit = 32 } = {}) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      if (!nonEmptyText(objective, 2000)) deny('INVALID_MEMORY_QUERY');
      if (!integer(limit, 1, 16) || !integer(profileLimit, 1, MAX_PROFILE)) deny('INVALID_MEMORY_QUERY');
      const queryStems = memoryStems(objective);
      const found = await query(
        'select * from ' + MEMORY_TABLES.episodes +
        ' where actor=$1 and tenant=$2 and account_id=$3 order by seq desc',
        [scope.actor, scope.tenant, accountId]
      );
      const scored = found.rows.map(row => {
        const body = JSON.parse(row.body);
        const doc = memoryStems(body.objective + ' ' + body.outcome + ' ' + body.tools.join(' '));
        let shared = 0;
        for (const stem of queryStems) if (doc.has(stem)) shared += 1;
        const score = queryStems.size === 0 || doc.size === 0 ? 0 : Math.floor(10000 * shared / (queryStems.size + doc.size));
        return {
          ...body,
          episodeId: row.episode_id,
          seq: Number(row.seq),
          at: Number(row.at_ms),
          hash: row.hash,
          prevHash: row.prev_hash,
          score
        };
      });
      scored.sort((a, b) => b.score - a.score || b.at - a.at || b.seq - a.seq);
      const facts = await store.profile(scope);
      return Object.freeze({
        profile: Object.freeze(facts.slice(0, profileLimit)),
        episodes: Object.freeze(scored.slice(0, limit))
      });
    },

    // Recompute the chain from the stored bodies. A record that was edited is
    // visible here, not merely improbable.
    async verify(scope) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      const found = await query(
        'select * from ' + MEMORY_TABLES.episodes +
        ' where actor=$1 and tenant=$2 and account_id=$3 order by seq',
        [scope.actor, scope.tenant, accountId]
      );
      let prevHash = MEMORY_GENESIS;
      for (let i = 0; i < found.rows.length; i++) {
        const row = found.rows[i];
        const seq = Number(row.seq);
        if (seq !== i + 1) return Object.freeze({ ok: false, episodes: found.rows.length, reason: 'SEQ_GAP' });
        if (row.prev_hash !== prevHash) return Object.freeze({ ok: false, episodes: found.rows.length, reason: 'BROKEN_LINK' });
        const expected = memoryEpisodeHash(prevHash, {
          seq,
          episodeId: row.episode_id,
          at: Number(row.at_ms),
          body: row.body
        });
        if (expected !== row.hash) return Object.freeze({ ok: false, episodes: found.rows.length, reason: 'HASH_MISMATCH' });
        prevHash = row.hash;
      }
      return Object.freeze({ ok: true, episodes: found.rows.length, head: prevHash });
    },

    // The stored tools of an episode, read from the `jsonb` column. This is
    // what the wire carried, as opposed to what the body said.
    async tools(scope, episodeId) {
      if (!scopeOK(scope)) deny('INVALID_MEMORY_SCOPE');
      if (!label(episodeId)) deny('INVALID_EPISODE');
      const found = await query(
        'select tools from ' + MEMORY_TABLES.episodes +
        ' where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4',
        [scope.actor, scope.tenant, accountId, episodeId]
      );
      return found.rows.length ? json(found.rows[0].tools) : null;
    },

    async close() {
      if (closed) return;
      closed = true;
      await client.close();
    }
  };
  return Object.freeze(store);
}
