import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMuseMemory, MAX_PROFILE } from '../src/muse/memory.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const other = { actor: 'alice', tenant: 'other' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-memory-'));
  const path = join(dir, 'memory.sqlite');
  const stores = [];
  const open = (opts = {}) => { const store = openMuseMemory(path, opts); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, open };
}

const episode = {
  threadId: 't1',
  objective: 'summarise the quarterly budget',
  outcome: 'the quarterly budget was summarised',
  status: 'done',
  tools: ['text.stats'],
  digest: 'a'.repeat(64)
};

test('a profile fact is stored with its source and can be replaced', (t) => {
  const store = fixture(t).open();
  const first = store.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  assert.equal(first.value, 'Asia/Kolkata');
  store.setProfile(scope, { key: 'timezone', value: 'Europe/London', source: 'user' });
  const profile = store.profile(scope);
  assert.equal(profile.length, 1);
  assert.equal(profile[0].value, 'Europe/London');
  assert.equal(profile[0].source, 'user');
});

test('a profile fact is invisible in another scope', (t) => {
  const store = fixture(t).open();
  store.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  assert.deepEqual(store.profile(other), []);
});

test('an invalid profile fact is refused', (t) => {
  const store = fixture(t).open();
  assert.throws(() => store.setProfile(scope, { key: 'Timezone', value: 'x', source: 'user' }), /INVALID_PROFILE_FACT/);
  assert.throws(() => store.setProfile(scope, { key: 'tz', value: 4, source: 'user' }), /INVALID_PROFILE_FACT/);
  assert.throws(() => store.setProfile(scope, { key: 'tz', value: 'x', source: 'not a label' }), /INVALID_PROFILE_FACT/);
});

test('the profile is bounded', (t) => {
  const store = fixture(t).open();
  for (let i = 0; i < MAX_PROFILE; i++) store.setProfile(scope, { key: `fact${i}`, value: 'x', source: 'operator' });
  assert.throws(() => store.setProfile(scope, { key: 'onemore', value: 'x', source: 'operator' }), /PROFILE_LIMIT_REACHED/);
});

test('an episode is appended and the chain verifies', (t) => {
  const store = fixture(t).open();
  const recorded = store.recordEpisode(scope, episode);
  assert.equal(recorded.seq, 1);
  assert.equal(store.episodes(scope).length, 1);
  assert.deepEqual(store.verify(scope), { ok: true, episodes: 1, head: recorded.hash });
});

test('an episode is invisible in another scope', (t) => {
  const store = fixture(t).open();
  store.recordEpisode(scope, episode);
  assert.deepEqual(store.episodes(other), []);
  assert.equal(store.verify(other).ok, true);
});

test('an invalid episode is refused', (t) => {
  const store = fixture(t).open();
  assert.throws(() => store.recordEpisode(scope, { ...episode, status: 'waiting' }), /INVALID_EPISODE/);
  assert.throws(() => store.recordEpisode(scope, { ...episode, outcome: '' }), /INVALID_EPISODE/);
  assert.throws(() => store.recordEpisode(scope, { ...episode, tools: ['not a capability'] }), /INVALID_EPISODE/);
  assert.throws(() => store.recordEpisode(scope, { ...episode, digest: 'zz' }), /INVALID_EPISODE/);
});

test('an edited episode is detected by verify', (t) => {
  const f = fixture(t);
  let store = f.open();
  store.recordEpisode(scope, episode);
  store.close();
  const raw = new DatabaseSync(f.path);
  raw.prepare('UPDATE muse_episodes SET body=? WHERE seq=1').run(JSON.stringify({ ...episode, outcome: 'tampered' }));
  raw.close();
  store = f.open();
  assert.equal(store.verify(scope).ok, false);
});

test('recall ranks a relevant episode first and includes the profile', (t) => {
  const store = fixture(t).open();
  store.setProfile(scope, { key: 'timezone', value: 'Asia/Kolkata', source: 'operator' });
  store.recordEpisode(scope, episode);
  store.recordEpisode(scope, { ...episode, threadId: 't2', objective: 'rename a holiday photo', outcome: 'the photo was renamed', tools: [] });
  const recalled = store.recall(scope, { objective: 'summarise the quarterly budget' });
  assert.equal(recalled.profile[0].key, 'timezone');
  assert.equal(recalled.episodes[0].objective, episode.objective);
  assert.ok(recalled.episodes[0].score > recalled.episodes[1].score);
});

test('recall is deterministic and bounded', (t) => {
  const store = fixture(t).open();
  store.recordEpisode(scope, episode);
  store.recordEpisode(scope, { ...episode, threadId: 't2' });
  const a = store.recall(scope, { objective: 'summarise the quarterly budget', limit: 1 });
  const b = store.recall(scope, { objective: 'summarise the quarterly budget', limit: 1 });
  assert.deepEqual(a, b);
  assert.equal(a.episodes.length, 1);
});

test('an invalid recall query is refused', (t) => {
  const store = fixture(t).open();
  assert.throws(() => store.recall(scope, { objective: '' }), /INVALID_MEMORY_QUERY/);
  assert.throws(() => store.recall(scope, { objective: 'x', limit: 0 }), /INVALID_MEMORY_QUERY/);
});

test('a clock that moves backwards is refused', (t) => {
  const f = fixture(t);
  let now = 1000;
  const store = f.open({ clock: () => now });
  store.setProfile(scope, { key: 'tz', value: 'x', source: 'operator' });
  now = 500;
  assert.throws(() => store.recordEpisode(scope, episode), /INVALID_CLOCK/);
});
