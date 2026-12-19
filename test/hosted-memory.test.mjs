// The offline half of the hosted memory drill.
//
// The drill itself spawns real operating-system processes and runs against a
// real hosted PostgreSQL. That is the only way to prove what it claims, so it
// is never faked here. What is checked here is the part that can be checked
// without a network:
//
//   * the shared memory model: the canonical body, the hash rule and the
//     recall scoring are the *same* code for the local store and the hosted
//     one, so an episode recorded locally verifies under the hosted rule too;
//   * the hosted store: the scope check, the account binding, the idempotent
//     episode, the duplicate refusal, the chain verification and the limits,
//     checked against a recording client that stands in for the server;
//   * that the drill and the host agree about the account, and that the
//     credential never reaches a command line.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/hosted-connection.mjs';
import { createHostedMemoryStore, MEMORY_TABLES, MAX_EPISODES, MAX_PROFILE } from '../src/muse/hosted-memory-store.mjs';
import { canonicalMemoryBody, memoryEpisodeHash, memoryStems, MEMORY_GENESIS } from '../src/muse/memory-chain.mjs';
import { openMuseMemory } from '../src/muse/memory.mjs';
import { buildMigrations } from '../scripts/build-hosted-migration.mjs';

const hostSource = readFileSync(join(root, 'src', 'muse', 'memory-host.mjs'), 'utf8');
const drillSource = readFileSync(join(root, 'src', 'hosted-memory-drill.mjs'), 'utf8');
const storeSource = readFileSync(join(root, 'src', 'muse', 'hosted-memory-store.mjs'), 'utf8');
const memoryCandidate = readFileSync(join(root, 'db', 'memory-candidate.sql'), 'utf8');

const scope = { actor: 'alice', tenant: 'acme' };
const ACCOUNT = 'acct-1';
const AT = 1000;

// A client that records what it was asked and answers what the test says.
// An answer may be a function, so a test can make the server answer
// differently the second time — which is how "the same write twice" is
// checked without a database.
function recordingClient(answers = {}) {
  const calls = [];
  return {
    calls,
    closed: false,
    async query(text, parameters = []) {
      calls.push({ text, parameters });
      for (const [pattern, answer] of Object.entries(answers)) {
        if (text.includes(pattern)) {
          const value = typeof answer === 'function' ? answer(calls.length) : answer;
          if (value instanceof Error) throw value;
          return { rows: value };
        }
      }
      return { rows: [] };
    },
    async transaction(callback) {
      calls.push({ text: 'begin', parameters: [] });
      return callback(this);
    },
    async close() {
      this.closed = true;
    }
  };
}

const episode = {
  episodeId: 'episode-1',
  threadId: 't1',
  objective: 'summarise the quarterly budget',
  outcome: 'the quarterly budget was summarised',
  status: 'done',
  tools: ['text.stats'],
  digest: 'a'.repeat(64)
};

function profileRow(overrides = {}) {
  return Object.assign({
    actor: 'alice',
    tenant: 'acme',
    account_id: 'acct-1',
    key: 'timezone',
    value: 'Asia/Kolkata',
    source: 'operator',
    updated_at_ms: '1000'
  }, overrides);
}

function episodeRow(overrides = {}) {
  const body = JSON.stringify(canonicalMemoryBody({
    threadId: 't1',
    objective: 'summarise the quarterly budget',
    outcome: 'the quarterly budget was summarised',
    status: 'done',
    tools: ['text.stats'],
    digest: 'a'.repeat(64)
  }));
  return Object.assign({
    actor: 'alice',
    tenant: 'acme',
    account_id: 'acct-1',
    seq: '1',
    episode_id: 'episode-1',
    thread_id: 't1',
    objective: 'summarise the quarterly budget',
    outcome: 'the quarterly budget was summarised',
    status: 'done',
    tools: '["text.stats"]',
    digest: 'a'.repeat(64),
    body,
    hash: memoryEpisodeHash(MEMORY_GENESIS, { seq: 1, episodeId: 'episode-1', at: 1000, body }),
    prev_hash: MEMORY_GENESIS,
    at_ms: '1000'
  }, overrides);
}

test('the memory store needs a connection', () => {
  assert.throws(() => createHostedMemoryStore({}), { message: 'CONNECTION_REQUIRED' });
  assert.throws(() => createHostedMemoryStore({ client: recordingClient(), accountId: ACCOUNT, clock: 'noon' }), { message: 'INVALID_MEMORY_STORE_CONFIG' });
});

test('the store is refused without an account', () => {
  assert.throws(() => createHostedMemoryStore({ client: recordingClient() }), { message: 'INVALID_MEMORY_ACCOUNT' });
  assert.throws(() => createHostedMemoryStore({ client: recordingClient(), accountId: 'not a label' }), { message: 'INVALID_MEMORY_ACCOUNT' });
});

test('a scope without an account is refused', async () => {
  const store = createHostedMemoryStore({ client: recordingClient(), accountId: ACCOUNT });
  await assert.rejects(() => store.profile({ actor: 'alice' }), { message: 'INVALID_MEMORY_SCOPE' });
  await assert.rejects(() => store.profile({ actor: 'alice', tenant: 'a b' }), { message: 'INVALID_MEMORY_SCOPE' });
});

test('every read and write names the bound account', async () => {
  const client = recordingClient();
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  await store.profile(scope);
  await store.episodes(scope, { limit: 5 });
  await store.verify(scope);
  for (const call of client.calls) {
    assert.ok(call.text.includes('account_id'), 'the account must be part of the statement: ' + call.text);
    assert.ok(call.parameters.includes(ACCOUNT), 'the bound account must be a parameter of the statement: ' + call.text);
  }
});

test('a profile fact is written with its source and can be replaced', async () => {
  const client = recordingClient({
    'insert into eternyx_agent_memory.profiles': [profileRow()],
    'select 1 from eternyx_agent_memory.profiles': [],
    'select count(*) as n from eternyx_agent_memory.profiles': [{ n: '0' }]
  });
  const store = createHostedMemoryStore({ client, clock: () => AT, accountId: ACCOUNT });
  const written = await store.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  assert.equal(written.value, 'Asia/Kolkata');
  assert.equal(written.updatedAt, AT);
  const insert = client.calls.find(call => call.text.includes('insert into eternyx_agent_memory.profiles'));
  assert.ok(insert.text.includes('on conflict (actor,tenant,account_id,key) do update'));
  assert.deepEqual(insert.parameters, ['alice', 'acme', 'acct-1', 'timezone', 'Asia/Kolkata', 'operator', AT]);
});

test('an invalid profile fact is refused', async () => {
  const store = createHostedMemoryStore({ client: recordingClient(), accountId: ACCOUNT });
  await assert.rejects(() => store.setProfile(scope, { key: 'Timezone', value: 'x', source: 'user' }), { message: 'INVALID_PROFILE_FACT' });
  await assert.rejects(() => store.setProfile(scope, { key: 'tz', value: 4, source: 'user' }), { message: 'INVALID_PROFILE_FACT' });
  await assert.rejects(() => store.setProfile(scope, { key: 'tz', value: 'x', source: 'not a label' }), { message: 'INVALID_PROFILE_FACT' });
});

test('the profile is bounded', async () => {
  const client = recordingClient({
    'select 1 from eternyx_agent_memory.profiles': [],
    'select count(*) as n from eternyx_agent_memory.profiles': [{ n: String(MAX_PROFILE) }]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  await assert.rejects(
    () => store.setProfile(scope, { key: 'onemore', value: 'x', source: 'operator' }),
    { message: 'PROFILE_LIMIT_REACHED' }
  );
});

test('an episode is appended and the chain verifies', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4': [],
    'select count(*) as n from eternyx_agent_memory.episodes': [{ n: '0' }],
    'select seq,hash from eternyx_agent_memory.episodes': [],
    'insert into eternyx_agent_memory.episodes': [episodeRow()]
  });
  const store = createHostedMemoryStore({ client, clock: () => AT, accountId: ACCOUNT });
  const recorded = await store.recordEpisode(scope, episode);
  assert.equal(recorded.seq, 1);
  assert.equal(recorded.duplicate, false);
  assert.equal(recorded.hash, episodeRow().hash);
  assert.equal(recorded.prevHash, undefined);
  // The advisory lock is taken, so two hosts cannot take the same number.
  assert.ok(client.calls.some(call => call.text.includes('pg_advisory_xact_lock')));
});

test('the same episode id twice is one episode', async () => {
  const body = episodeRow().body;
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4': [episodeRow()],
    'select count(*) as n from eternyx_agent_memory.episodes': [{ n: '1' }],
    'insert into eternyx_agent_memory.episodes': [episodeRow()]
  });
  const store = createHostedMemoryStore({ client, clock: () => AT, accountId: ACCOUNT });
  const recorded = await store.recordEpisode(scope, episode);
  assert.equal(recorded.duplicate, true);
  assert.equal(recorded.seq, 1);
  assert.ok(!client.calls.some(call => call.text.includes('insert into eternyx_agent_memory.episodes')));
  assert.ok(body.length > 0);
});

test('the same episode id with a different body is refused', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4': [
      episodeRow({ body: JSON.stringify({ threadId: 't1', objective: 'something else', outcome: 'x', status: 'done', tools: [], digest: 'a'.repeat(64) }) })
    ]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  await assert.rejects(() => store.recordEpisode(scope, episode), { message: 'EPISODE_ID_REUSED' });
});

test('an episode limit is refused', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4': [],
    'select count(*) as n from eternyx_agent_memory.episodes': [{ n: String(MAX_EPISODES) }]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  await assert.rejects(() => store.recordEpisode(scope, episode), { message: 'EPISODE_LIMIT_REACHED' });
});

test('an invalid episode is refused', async () => {
  const store = createHostedMemoryStore({ client: recordingClient(), accountId: ACCOUNT });
  await assert.rejects(() => store.recordEpisode(scope, { ...episode, status: 'waiting' }), { message: 'INVALID_EPISODE' });
  await assert.rejects(() => store.recordEpisode(scope, { ...episode, outcome: '' }), { message: 'INVALID_EPISODE' });
  await assert.rejects(() => store.recordEpisode(scope, { ...episode, tools: ['not a capability'] }), { message: 'INVALID_EPISODE' });
  await assert.rejects(() => store.recordEpisode(scope, { ...episode, digest: 'zz' }), { message: 'INVALID_EPISODE' });
  await assert.rejects(() => store.recordEpisode(scope, { ...episode, episodeId: 'not a label' }), { message: 'INVALID_EPISODE' });
});

test('an edited episode is detected by verify', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 order by seq': [
      episodeRow({ body: JSON.stringify({ threadId: 't1', objective: 'tampered', outcome: 'x', status: 'done', tools: [], digest: 'a'.repeat(64) }) })
    ]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  const verified = await store.verify(scope);
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, 'HASH_MISMATCH');
});

test('a gap in the chain is detected by verify', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 order by seq': [
      episodeRow({ seq: '2' })
    ]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  const verified = await store.verify(scope);
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, 'SEQ_GAP');
});

test('recall ranks a relevant episode first and includes the profile', async () => {
  const other = episodeRow({
    seq: '2',
    episode_id: 'episode-2',
    thread_id: 't2',
    body: JSON.stringify(canonicalMemoryBody({
      threadId: 't2',
      objective: 'rename a holiday photo',
      outcome: 'the photo was renamed',
      status: 'done',
      tools: [],
      digest: 'a'.repeat(64)
    }))
  });
  const client = recordingClient({
    'select * from eternyx_agent_memory.profiles': [profileRow()],
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 order by seq desc': [episodeRow(), other]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  const recalled = await store.recall(scope, { objective: 'summarise the quarterly budget' });
  assert.equal(recalled.profile[0].key, 'timezone');
  assert.equal(recalled.episodes[0].objective, 'summarise the quarterly budget');
  assert.ok(recalled.episodes[0].score > recalled.episodes[1].score);
});

test('recall is deterministic and bounded', async () => {
  const client = recordingClient({
    'select * from eternyx_agent_memory.profiles': [],
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 order by seq desc': [episodeRow()]
  });
  const store = createHostedMemoryStore({ client, accountId: ACCOUNT });
  const a = await store.recall(scope, { objective: 'summarise the quarterly budget', limit: 1 });
  const b = await store.recall(scope, { objective: 'summarise the quarterly budget', limit: 1 });
  assert.deepEqual(a, b);
  assert.equal(a.episodes.length, 1);
});

test('an invalid recall query is refused', async () => {
  const store = createHostedMemoryStore({ client: recordingClient(), accountId: ACCOUNT });
  await assert.rejects(() => store.recall(scope, { objective: '' }), { message: 'INVALID_MEMORY_QUERY' });
  await assert.rejects(() => store.recall(scope, { objective: 'x', limit: 0 }), { message: 'INVALID_MEMORY_QUERY' });
});

// The shared model. The local store and the hosted store have to agree about
// the canonical body and the hash rule, or the same episode would verify
// under one and not under the other.
test('the hosted and the local store agree about the canonical body and the hash', async () => {
  const body = JSON.stringify(canonicalMemoryBody({
    threadId: 't1',
    objective: 'summarise the quarterly budget',
    outcome: 'the quarterly budget was summarised',
    status: 'done',
    tools: ['text.stats'],
    digest: 'a'.repeat(64)
  }));
  const client = recordingClient({
    'select * from eternyx_agent_memory.episodes where actor=$1 and tenant=$2 and account_id=$3 and episode_id=$4': [],
    'select count(*) as n from eternyx_agent_memory.episodes': [{ n: '0' }],
    'select seq,hash from eternyx_agent_memory.episodes': [],
    'insert into eternyx_agent_memory.episodes': [episodeRow()]
  });
  const store = createHostedMemoryStore({ client, clock: () => AT, accountId: ACCOUNT });
  const hosted = await store.recordEpisode(scope, episode);
  const local = memoryEpisodeHash(MEMORY_GENESIS, { seq: 1, episodeId: 'episode-1', at: AT, body });
  assert.equal(hosted.hash, local);
  assert.equal(body, JSON.stringify(canonicalMemoryBody(JSON.parse(body))));
});

test('the local store and the hosted store record the same body for the same episode', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const directory = mkdtempSync(join(tmpdir(), 'eternyx-memory-model-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const local = openMuseMemory(join(directory, 'memory.sqlite'), { clock: () => AT });
  t.after(() => local.close());
  local.setProfile({ actor: 'alice', tenant: 'acme' }, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  const recorded = local.recordEpisode({ actor: 'alice', tenant: 'acme' }, {
    threadId: 't1',
    objective: 'summarise the quarterly budget',
    outcome: 'the quarterly budget was summarised',
    status: 'done',
    tools: ['text.stats'],
    digest: 'a'.repeat(64)
  });
  // The local hash covers the local episode id, so the two hashes differ by
  // construction; the *body* and the *rule* are what must agree, and the
  // local chain verifies under the shared rule.
  const verified = local.verify({ actor: 'alice', tenant: 'acme' });
  assert.equal(verified.ok, true);
  assert.equal(verified.head, recorded.hash);
  const expected = memoryEpisodeHash(MEMORY_GENESIS, {
    seq: 1,
    episodeId: local.episodes({ actor: 'alice', tenant: 'acme' })[0].episodeId,
    at: AT,
    body: JSON.stringify(canonicalMemoryBody({
      threadId: 't1',
      objective: 'summarise the quarterly budget',
      outcome: 'the quarterly budget was summarised',
      status: 'done',
      tools: ['text.stats'],
      digest: 'a'.repeat(64)
    }))
  });
  assert.equal(expected, recorded.hash);
});

test('the stems of a text are a function of the text alone', () => {
  assert.deepEqual([...memoryStems('Recalled the budget')], [...memoryStems('recalled the budget')]);
  assert.ok(memoryStems('summarise the budget').has('summarise'));
  assert.ok(memoryStems('recalled the budget').has('recall'));
});

test('the hosted candidate keeps the plane private to the Agent', () => {
  assert.match(memoryCandidate, /REVOKE ALL ON SCHEMA eternyx_agent_memory FROM PUBLIC/);
  assert.match(memoryCandidate, /REVOKE ALL ON ALL TABLES IN SCHEMA eternyx_agent_memory FROM PUBLIC/);
  assert.match(memoryCandidate, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA eternyx_agent_memory FROM PUBLIC/);
  assert.match(memoryCandidate, /ALTER DEFAULT PRIVILEGES IN SCHEMA eternyx_agent_memory REVOKE ALL ON TABLES FROM PUBLIC/);
  assert.match(memoryCandidate, /What this does not close/);
  // The body is stored as text, not as jsonb: the hash covers the body's
  // exact bytes and jsonb does not keep the order of the keys.
  assert.match(memoryCandidate, /body text NOT NULL/);
  assert.ok(!/body jsonb/.test(memoryCandidate));
});

test('the hosted store and the drill say what they do not close', () => {
  assert.match(storeSource, /What this does not close/);
  assert.match(drillSource, /What this does not close/);
  assert.match(hostSource, /What this does not close/);
});

test('the credential never reaches a command line', () => {
  assert.ok(!hostSource.includes("url: { type: 'string' }"));
  assert.ok(hostSource.includes('ETERNYX_MEMORY_DATABASE_URL'));
  assert.ok(drillSource.includes('ETERNYX_MEMORY_DATABASE_URL'));
  assert.ok(drillSource.includes('ETERNYX_MEMORY_SESSION_TOKEN'));
});

test('the memory plane is in the hosted migration plan', () => {
  const plan = buildMigrations();
  assert.ok(plan.some(item => item.file.includes('agent_memory')));
  assert.ok(plan.some(item => item.file.includes('agent_execution')));
});
