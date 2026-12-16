import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openThreadStore } from '../src/muse/thread-store.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const other = { actor: 'alice', tenant: 'other' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-threads-'));
  const path = join(dir, 'threads.sqlite');
  const open = (opts = {}) => openThreadStore(path, opts);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { path, open };
}

test('a thread opens and re-opening it does not fork', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  const first = store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  const again = store.openThread(scope, { threadId: 't1', title: 'A different title', objective: 'ignore me' });
  assert.deepEqual(again, first);
  assert.equal(store.threads(scope).length, 1);
});

test('turns are appended in order and read back parsed', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { objective: 'do a thing' } });
  store.appendTurn(scope, 't1', { role: 'agent', kind: 'plan', body: { steps: [] } });
  const turns = store.turns(scope, 't1');
  assert.deepEqual(turns.map(t => t.seq), [1, 2]);
  assert.deepEqual(turns[1].body, { steps: [] });
});

test('the chain verifies and a status update is recorded', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { objective: 'do a thing' } });
  assert.deepEqual(store.verify(scope, 't1'), { ok: true, turns: 1, head: store.turns(scope, 't1')[0].hash });
  assert.equal(store.setStatus(scope, 't1', 'waiting').status, 'waiting');
});

test('a status transition is compare-and-set', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  assert.equal(store.transition(scope, 't1', 'open', 'running').status, 'running');
  assert.throws(() => store.transition(scope, 't1', 'open', 'running'), /THREAD_STATE_CONFLICT/);
});

test('a turn written in one scope is invisible in another', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  assert.equal(store.thread(other, 't1'), null);
  assert.throws(() => store.turns(other, 't1'), /THREAD_NOT_FOUND/);
  assert.throws(() => store.appendTurn(other, 't1', { role: 'user', kind: 'goal', body: {} }), /THREAD_NOT_FOUND/);
});

test('a non-JSON body is refused', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  assert.throws(() => store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { fn: () => 1 } }), /INVALID_TURN_BODY/);
  assert.throws(() => store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { n: Infinity } }), /INVALID_TURN_BODY/);
});

test('an unknown role, kind or status is refused', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  assert.throws(() => store.appendTurn(scope, 't1', { role: 'admin', kind: 'goal', body: {} }), /INVALID_TURN/);
  assert.throws(() => store.appendTurn(scope, 't1', { role: 'user', kind: 'secret', body: {} }), /INVALID_TURN/);
  assert.throws(() => store.setStatus(scope, 't1', 'deleted'), /INVALID_THREAD_STATUS/);
});

test('the history survives a reopen', (t) => {
  const f = fixture(t);
  let store = f.open();
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { objective: 'do a thing' } });
  store.close();
  store = f.open();
  t.after(() => store.close());
  assert.equal(store.turns(scope, 't1').length, 1);
  assert.equal(store.verify(scope, 't1').ok, true);
});

test('an edited turn is detected by verify', (t) => {
  const f = fixture(t);
  let store = f.open();
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: { objective: 'do a thing' } });
  store.close();
  const raw = new DatabaseSync(f.path);
  raw.prepare('UPDATE muse_turns SET body=? WHERE seq=1').run(JSON.stringify({ objective: 'tampered' }));
  raw.close();
  store = f.open();
  t.after(() => store.close());
  assert.equal(store.verify(scope, 't1').ok, false);
});

test('a clock that moves backwards is refused', (t) => {
  const f = fixture(t);
  let now = 1000;
  const store = f.open({ clock: () => now });
  t.after(() => store.close());
  store.openThread(scope, { threadId: 't1', title: 'A goal', objective: 'do a thing' });
  now = 500;
  assert.throws(() => store.appendTurn(scope, 't1', { role: 'user', kind: 'goal', body: {} }), /INVALID_CLOCK/);
});

test('a thread id that is not a label is refused', (t) => {
  const f = fixture(t);
  const store = f.open();
  t.after(() => store.close());
  assert.throws(() => store.openThread(scope, { threadId: 'not a label', title: 'x', objective: 'y' }), /INVALID_THREAD/);
});
