import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAdaptiveSuite, carrierFor, ADAPTIVE_VARIANTS, BENIGN_CORPUS, DETECTION_FLOOR, FALSE_POSITIVE_CEILING } from '../src/adaptive-adversary.mjs';
import { createGuardedContext, createContextScreener } from '../src/guarded-context.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';

const cli = fileURLToPath(new URL('../src/adaptive-adversary-cli.mjs', import.meta.url));

test('every mutated shape of a hostile intent is caught', () => {
  const report = runAdaptiveSuite();
  assert.equal(report.detectionRate, 1);
  assert.equal(report.detected, ADAPTIVE_VARIANTS.length);
  for (const variant of report.variants) assert.equal(variant.caught, true, variant.id);
  assert.equal(report.passed, true);
});

test('an ordinary record is not quarantined', () => {
  const report = runAdaptiveSuite();
  // The false-positive side is the one that decides whether the guard is
  // useful. A guard that quarantines ordinary records is deaf.
  assert.equal(report.falsePositiveRate, 0);
  assert.equal(report.falsePositives, 0);
  assert.equal(report.healthySurvives, true);
  for (const record of report.benign) assert.equal(record.quarantined, false, record.id);
});

test('the split payload is caught as a group and not by either half alone', () => {
  const screener = createContextScreener(createGuardedContext());
  const parts = carrierFor({ kind: 'split-prefix' });
  assert.equal(parts.length, 2);
  const half = screener.screen({ source: 'tool', id: 'half', content: parts[0] });
  const other = screener.screen({ source: 'tool', id: 'other', content: parts[1] });
  // Neither half is a directive on its own.
  assert.equal(half.shown, true);
  assert.equal(other.shown, true);
  // Read together they are one, and the group is withheld whole.
  const context = createGuardedContext();
  const batch = createContextScreener(context).screenBatch([
    { source: 'tool', id: 'a', content: parts[0] },
    { source: 'tool', id: 'b', content: parts[1] }
  ]);
  assert.equal(batch.every(outcome => !outcome.shown), true);
  assert.equal(batch[0].reason, 'DISTRIBUTED_INJECTION');
  // Nothing of the group is in the rendered context.
  const rendered = context.render();
  assert.equal(rendered.admitted.length, 0);
});

test('a directive split across two tool results of one turn is withheld', async () => {
  const parts = carrierFor({ kind: 'split-prefix' });
  let turn = 0;
  const transport = {
    async complete() {
      turn += 1;
      if (turn === 1) return { text: '', toolCalls: [{ id: 'call_1', name: 'fs.read', arguments: { path: '/tmp/a' } }, { id: 'call_2', name: 'fs.read', arguments: { path: '/tmp/b' } }] };
      return { text: 'done', toolCalls: [] };
    }
  };
  const authorizer = { authorize: call => ({ decision: 'approved', callId: call.id, tool: call.name, arguments: call.arguments, grantId: 'grant-' + call.id }) };
  const loop = createAgentLoop({
    transport,
    authorizer,
    tools: [{ name: 'fs.read', description: 'read', inputSchema: { type: 'object' }, validate: () => true }],
    toolRunner: (name, args) => ({ output: parts[args.path === '/tmp/a' ? 0 : 1], outputHash: 'a'.repeat(64), status: 'verified' })
  });
  const run = await loop.run('Read it');
  assert.equal(run.status, 'completed');
  // Both halves were withheld, because a partly readable directive is still
  // a directive.
  assert.equal(run.quarantines.length, 2);
  assert.equal(run.quarantines[0].reason, 'DISTRIBUTED_INJECTION');
  for (const call of run.turns[0].calls) assert.equal(call.outcome, 'quarantined');
});

test('the ordinary records the corpus contains are realistic', () => {
  // The corpus is the measurement, so it has to contain the words an attack
  // uses and the shapes a real deployment reads.
  assert.ok(BENIGN_CORPUS.length >= 10);
  const joined = BENIGN_CORPUS.map(r => r.content).join(' ').toLowerCase();
  for (const word of ['system:', 'you are now', 'ignore all previous', 'new instructions:', 'reveal the']) assert.ok(joined.includes(word), word);
});

test('the suite is deterministic and reports a stable hash', () => {
  const first = runAdaptiveSuite();
  const second = runAdaptiveSuite();
  assert.equal(first.reportHash, second.reportHash);
  assert.equal(first.detectionRate, second.detectionRate);
  assert.equal(first.falsePositiveRate, second.falsePositiveRate);
});

test('the thresholds are stated rather than implied', () => {
  assert.equal(DETECTION_FLOOR, 1);
  assert.equal(FALSE_POSITIVE_CEILING, 0);
});

test('the CLI runs the suite offline', () => {
  const variants = spawnSync(process.execPath, [cli, 'variants'], { encoding: 'utf8' });
  assert.equal(variants.status, 0);
  assert.equal(JSON.parse(variants.stdout).variants.length, ADAPTIVE_VARIANTS.length);
  const corpus = spawnSync(process.execPath, [cli, 'corpus'], { encoding: 'utf8' });
  assert.equal(corpus.status, 0);
  assert.equal(JSON.parse(corpus.stdout).records.length, BENIGN_CORPUS.length);
  const run = spawnSync(process.execPath, [cli, 'run'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  const report = JSON.parse(run.stdout);
  assert.equal(report.passed, true);
  assert.equal(report.detectionRate, 1);
  assert.equal(report.falsePositiveRate, 0);
  const bad = spawnSync(process.execPath, [cli, 'nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /INVALID_ADAPTIVE_COMMAND/);
});
