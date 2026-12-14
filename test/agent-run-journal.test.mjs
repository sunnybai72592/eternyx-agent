import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openAgentRunJournal } from '../src/agent-run-journal.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';
import { createAgentAuthorizer } from '../src/agent-authorization.mjs';

const cli = fileURLToPath(new URL('../src/agent-run-journal-cli.mjs', import.meta.url));

const scope = { actor: 'local-operator', tenant: 'local' };

function fixture(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-run-journal-'));
  const path = join(dir, 'runs.sqlite');
  const open = () => openAgentRunJournal(path, { mode: 'local-rehearsal', scope, ...over });
  const journal = open();
  t.after(() => { try { journal.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, journal, open };
}

const checkpoint = (over = {}) => ({
  messages: [{ role: 'user', content: 'Add two lists' }],
  turns: [],
  receipts: [],
  refusals: [],
  quarantines: [],
  seenIds: [],
  grantIds: [],
  proposedCount: 0,
  final: null,
  ledgerOutcomes: [],
  ...over
});

test('a checkpoint round-trips, is hash-verified and survives a reopen', (t) => {
  const { journal, open } = fixture(t);
  journal.save('run_1', { objective: 'Add two lists', checkpoint: checkpoint(), state: 'running' });
  const loaded = journal.load('run_1');
  assert.equal(loaded.objective, 'Add two lists');
  assert.equal(loaded.state, 'running');
  assert.deepEqual(loaded.checkpoint.messages, [{ role: 'user', content: 'Add two lists' }]);

  journal.close();
  const reopened = open();
  t.after(() => reopened.close());
  assert.equal(reopened.load('run_1').state, 'running');
  assert.equal(reopened.verify().valid, true);
  assert.equal(reopened.events()[0].kind, 'checkpoint');
});

test('the journal is scope-bound and refuses another actor', (t) => {
  const { dir, journal } = fixture(t);
  journal.save('run_1', { objective: 'x', checkpoint: checkpoint(), state: 'running' });
  journal.close();
  assert.throws(() => openAgentRunJournal(join(dir, 'runs.sqlite'), {
    mode: 'local-rehearsal', scope: { actor: 'someone-else', tenant: 'local' }
  }), /RUN_JOURNAL_SCOPE_DENIED/);
});

test('a tampered checkpoint is refused instead of resumed from', (t) => {
  const { journal, path } = fixture(t);
  journal.save('run_1', { objective: 'x', checkpoint: checkpoint(), state: 'running' });
  const db = new DatabaseSync(path);
  db.prepare('UPDATE runs SET checkpoint=? WHERE run_id=?').run(JSON.stringify(checkpoint({ final: 'forged' })), 'run_1');
  db.close();
  assert.throws(() => journal.load('run_1'), /RUN_CHECKPOINT_INTEGRITY/);
});

test('clear drops the resumable checkpoint but keeps the event trail', (t) => {
  const { journal } = fixture(t);
  journal.save('run_1', { objective: 'x', checkpoint: checkpoint(), state: 'running' });
  assert.deepEqual(journal.clear('run_1'), { cleared: true });
  assert.equal(journal.load('run_1'), null);
  assert.equal(journal.events().some(e => e.kind === 'cleared'), true);
  assert.equal(journal.verify().valid, true);
});

test('an invalid checkpoint shape is refused', (t) => {
  const { journal } = fixture(t);
  assert.throws(() => journal.save('run_1', { objective: 'x', checkpoint: [], state: 'running' }), /INVALID_RUN_CHECKPOINT/);
  assert.throws(() => journal.save('run_1', { objective: 'x', checkpoint: checkpoint(), state: 'bogus' }), /INVALID_RUN_STATE/);
  assert.throws(() => journal.save('bad id', { objective: 'x', checkpoint: checkpoint(), state: 'running' }), /INVALID_RUN_ID/);
});

function scripted(turns) {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      const turn = turns[Math.min(calls.length - 1, turns.length - 1)];
      if (typeof turn === 'string') throw new Error(turn);
      return turn;
    }
  };
}
const call = (id, name, args) => ({ id, name, arguments: args });

test('a run resumes from the last completed turn after a crash', async (t) => {
  const { journal } = fixture(t);
  const authorizer = createAgentAuthorizer();
  // The first process finishes turn 1, then dies before it can write a
  // terminal state. The wrapper drops the terminal save, which is exactly the
  // window a crash leaves behind: a `running` checkpoint and no failure row.
  const crashed = { load: id => journal.load(id), save: (id, req) => req.state === 'running' ? journal.save(id, req) : undefined };
  const first = await createAgentLoop({
    transport: scripted([
      { text: null, toolCalls: [call('call_1', 'math.sum', { values: [2, 3] })] },
      'MODEL_CONNECTION_ERROR'
    ]),
    authorizer, journal: crashed, runId: 'run_1', maxSteps: 4
  }).run('Add two lists');
  assert.equal(first.status, 'failed');
  assert.equal(journal.load('run_1').state, 'running');
  assert.equal(journal.load('run_1').checkpoint.turns.length, 1);
  assert.equal(authorizer.stats().grants, 1);

  // The restarted process continues from the checkpoint: the model is asked
  // for the next turn only, and the first tool call is not run again.
  const second = await createAgentLoop({
    transport: scripted([{ text: 'The sum is 5.', toolCalls: [] }]),
    authorizer, journal, runId: 'run_1', maxSteps: 4
  }).run('Add two lists');
  assert.equal(second.status, 'completed');
  assert.equal(second.final, 'The sum is 5.');
  assert.equal(second.turns.length, 2);
  assert.equal(second.receipts.length, 1);
  assert.equal(second.journal.resumed, true);
  assert.equal(authorizer.stats().grants, 1);
  assert.equal(journal.load('run_1').state, 'completed');
});

test('a checkpoint for a different objective is not resumed', async (t) => {
  const { journal } = fixture(t);
  journal.save('run_1', { objective: 'something else', checkpoint: checkpoint(), state: 'running' });
  const result = await createAgentLoop({
    transport: scripted([{ text: 'done', toolCalls: [] }]),
    authorizer: createAgentAuthorizer(), journal, runId: 'run_1'
  }).run('Add two lists');
  assert.equal(result.journal.resumed, false);
  assert.equal(result.turns.length, 1);
});

test('the journal CLI lists, inspects, verifies and clears a run', (t) => {
  const { journal, path } = fixture(t);
  journal.save('run_cli', { objective: 'Add two lists', checkpoint: checkpoint(), state: 'running' });
  journal.close();
  const run = args => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--journal', path], { encoding: 'utf8' }));
  const status = run(['status']);
  assert.equal(status.runs, 1);
  assert.equal(status.states.running, 1);
  const inspected = run(['inspect', '--id', 'run_cli']);
  assert.equal(inspected.objective, 'Add two lists');
  assert.equal(inspected.state, 'running');
  assert.equal(run(['verify']).valid, true);
  assert.deepEqual(run(['clear', '--id', 'run_cli']), { cleared: true });
  assert.equal(run(['list']).runs.length, 0);
  assert.throws(() => run(['inspect', '--id', 'run_cli']), /RUN_NOT_FOUND/);
});
