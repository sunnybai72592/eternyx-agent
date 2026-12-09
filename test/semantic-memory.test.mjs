import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSemanticMemory, semanticRank, project, CONCEPTS } from '../src/semantic-memory.mjs';
import { openMemoryStore } from '../src/memory.mjs';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-semantic-'));
  const path = join(dir, 'semantic.sqlite');
  const store = openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, store };
}

test('the store is locked outside offline rehearsal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-semantic-'));
  const path = join(dir, 'semantic.sqlite');
  assert.throws(() => openSemanticMemory(path, { scope: { actor: 'a', tenant: 'b' } }), /SEMANTIC_MEMORY_LOCKED/);
  assert.throws(() => openSemanticMemory(path, { mode: 'offline-rehearsal' }), /INVALID_SEMANTIC_SCOPE/);
  assert.throws(() => openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'a', tenant: 'b' }, clock: 'no' }), /INVALID_SEMANTIC_CLOCK/);
  rmSync(dir, { recursive: true, force: true });
});

test('a store bound to one scope refuses another scope', t => {
  const { dir, path } = fixture(t);
  assert.throws(() => openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'other-operator', tenant: 'local' } }), /SEMANTIC_SCOPE_DENIED/);
  assert.throws(() => openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'other' } }), /SEMANTIC_SCOPE_DENIED/);
  rmSync(dir, { recursive: true, force: true });
});
test('the concept projection is deterministic and concept bearing', () => {
  const a = project('The total of the batch');
  const b = project('The total of the batch');
  assert.deepEqual(a, b);
  assert.ok(a.concepts.includes('arithmetic.total'));
  assert.equal(project('a of the').stems.length, 0);
});

test('a conceptual match is found where a lexical match would be impossible', t => {
  const { store } = fixture(t);
  store.remember({ kind: 'knowledge', title: 'Aggregate of the batch', body: 'The aggregate of the batch is the total of all records.' });
  const hits = store.recall({ query: 'how much did the whole run add up to', limit: 5, minSimilarity: 0 });
  assert.equal(hits.length, 1);
  assert.ok(hits[0].sharedConcepts.includes('arithmetic.total'));
  assert.equal(hits[0].matchedBy, 'concept');
  assert.ok(hits[0].score > 0);
});

test('recall reports which of concept and terms carried the match', t => {
  const { store } = fixture(t);
  store.remember({ kind: 'knowledge', title: 'Verification receipts', body: 'A receipt verifies the run.' });
  const hits = store.recall({ query: 'receipt verification', limit: 5, minSimilarity: 0 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].matchedBy, 'concept+terms');
  assert.ok(hits[0].conceptScore > 0);
  assert.ok(hits[0].stemScore > 0);
});

test('an unrelated query returns nothing rather than a weak match', t => {
  const { store } = fixture(t);
  store.remember({ kind: 'knowledge', title: 'Aggregate of the batch', body: 'The aggregate of the batch is the total.' });
  const hits = store.recall({ query: 'zzzqqq wwwwvvvv', limit: 5, minSimilarity: 0 });
  assert.deepEqual(hits, []);
});

test('recall is scoped and never crosses the tenant', t => {
  const { store } = fixture(t);
  store.remember({ kind: 'note', title: 'Local note', body: 'A note about verification.' });
  const other = openSemanticMemory(join(storePath(t), 'other.sqlite'), { mode: 'offline-rehearsal', scope: { actor: 'someone-else', tenant: 'local' } });
  assert.deepEqual(other.recall({ query: 'verification', limit: 5, minSimilarity: 0 }), []);
  other.close();
});

function storePath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-semantic-other-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a trajectory is recorded and recalled by objective similarity', t => {
  const { store } = fixture(t);
  store.recordTrajectory({ objective: 'total of the batch', steps: [{ tool: 'math.sum', outcome: 'executed' }], outcome: 'completed' });
  store.recordTrajectory({ objective: 'count words in the report', steps: [{ tool: 'text.stats', outcome: 'executed' }], outcome: 'completed' });
  const hits = store.recallTrajectories({ objective: 'what is the aggregate of the batch', limit: 5, minSimilarity: 0 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].outcome, 'completed');
  assert.ok(hits[0].sharedConcepts.includes('arithmetic.total'));
  assert.deepEqual(hits[0].steps, [{ tool: 'math.sum', outcome: 'executed' }]);
});

test('a trajectory with an unknown outcome is refused', t => {
  const { store } = fixture(t);
  assert.throws(() => store.recordTrajectory({ objective: 'x', steps: [], outcome: 'exploded' }), /INVALID_SEMANTIC_TRAJECTORY/);
  assert.throws(() => store.recordTrajectory({ objective: 'x', steps: [{ tool: 'math.sum' }], outcome: 'completed' }), /INVALID_SEMANTIC_TRAJECTORY/);
});

test('verify reports a record whose body was edited out from under its index', t => {
  const { store, path } = fixture(t);
  store.remember({ kind: 'knowledge', title: 'Original', body: 'The original body about receipts.' });
  assert.equal(store.verify().valid, true);
  const db = new DatabaseSync(path);
  db.prepare('UPDATE semantic_records SET body=? WHERE id=(SELECT id FROM semantic_records LIMIT 1)').run('Tampered body');
  db.close();
  const reopened = openSemanticMemory(path, { mode: 'offline-rehearsal', scope: { actor: 'local-operator', tenant: 'local' } });
  const report = reopened.verify();
  assert.equal(report.valid, false);
  assert.equal(report.invalid.length, 1);
  reopened.close();
});

test('the semantic ranking ranks an already scoped memory handle by meaning', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-semantic-mem-'));
  const store = openMemoryStore(join(dir, 'memory.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const memory = store.scope({ actor: 'local-operator', tenant: 'local' });
  memory.save({ kind: 'knowledge', title: 'Aggregate of the batch', body: 'The aggregate of the batch is the total.' });
  memory.save({ kind: 'note', title: 'Unrelated', body: 'Nothing to see here.' });
  const hits = semanticRank(memory, 'how much did the whole run add up to', 5);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].sharedConcepts.includes('arithmetic.total'));
});

test('the concept lexicon is a fixed reviewed list', () => {
  assert.ok(Object.keys(CONCEPTS).length >= 10);
  assert.ok(Object.isFrozen(CONCEPTS));
});

test('the CLI refuses an unknown command', () => {
  const result = spawnSync(process.execPath, ['src/semantic-memory-cli.mjs', 'nonsense'], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_SEMANTIC_COMMAND/);
});
