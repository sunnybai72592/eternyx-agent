import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { openAutonomySupervisor, CONTINUOUS_LEVELS } from '../src/autonomy-supervisor.mjs';
import { createPrincipalAuthority } from '../src/principal.mjs';

const scope = { actor: 'local-operator', tenant: 'local' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-'));
  const path = join(dir, 'supervisor.sqlite');
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope });
  t.after(() => { supervisor.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, supervisor };
}

function principal(level) {
  const authority = createPrincipalAuthority({ key: randomBytes(48) });
  const role = level === 5 ? 'executive' : 'manager';
  const issued = authority.issue({ sub: 'owner', tenant: 'local', role, ttlMs: 600000 });
  const p = authority.verify(issued.token);
  authority.close();
  return p;
}

function mandate(overrides = {}) {
  return {
    mandateId: 'nightly-audit',
    objective: 'Run the nightly audit objectives unattended',
    level: 4,
    authorizedTools: ['math.sum', 'text.stats'],
    maxCycles: 5,
    maxExecutions: 10,
    maxDurationMs: 600000,
    productionAccess: true,
    externalTransactions: false,
    ...overrides
  };
}

// A fake durable scheduler that records the calls the supervisor makes.
function fakeScheduler(log) {
  return {
    claim(store, id, reviewHash) {
      log.push({ op: 'claim', store, id, reviewHash });
      if (id === 'busy') { const e = new Error('WORK_ITEM_ALREADY_LEASED'); e.message = 'WORK_ITEM_ALREADY_LEASED'; throw e; }
      return { store, workId: id, fence: 1, claimId: 'c1', leaseUntil: 0, attempt: 1 };
    },
    settle(claim, outcome, detail) {
      log.push({ op: 'settle', id: claim.workId, outcome, detail });
      if (outcome === 'completed') return { state: 'settled' };
      if (outcome === 'interrupted') return { state: 'dead', reason: 'AMBIGUOUS_INTERRUPTION', error: detail?.error ?? 'INTERRUPTED' };
      return { state: 'dead', reason: 'TERMINAL_FAILURE', error: detail?.error ?? 'FAILED' };
    }
  };
}

test('the supervisor is locked outside local rehearsal', () => {
  assert.throws(() => openAutonomySupervisor('/tmp/x.sqlite', { scope }), /SUPERVISOR_LOCKED/);
  assert.throws(() => openAutonomySupervisor('/tmp/x.sqlite', { mode: 'local-rehearsal' }), /INVALID_SUPERVISOR_SCOPE/);
});

test('the supervisor refuses a store owned by another scope', t => {
  const { path } = fixture(t);
  assert.throws(() => openAutonomySupervisor(path, { mode: 'local-rehearsal', scope: { actor: 'other', tenant: 'local' } }), /SUPERVISOR_SCOPE_DENIED/);
});

test('a mandate below L4 is refused', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ level: 3 }), principal: principal(4) }), /INVALID_MANDATE_LEVEL/);
});

test('external transactions below L5 are refused', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ externalTransactions: true }), principal: principal(4) }), /EXTERNAL_TRANSACTION_DENIED/);
});

test('a mandate may not exceed the principal that installs it', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ level: 5 }), principal: principal(4) }), /AUTONOMY_DENIED/);
});

test('a mandate is a proposal until it is approved with the exact typed review', t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  assert.equal(installed.state, 'awaiting_review');
  assert.equal(supervisor.active(), null);
  assert.throws(() => supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE' }), /SUPERVISOR_APPROVAL_REQUIRED/);
  const approved = supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  assert.equal(approved.state, 'active');
  assert.equal(supervisor.active().id, installed.id);
});

test('only one mandate may run unattended at a time', t => {
  const { supervisor } = fixture(t);
  const first = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: first.id, reviewHash: first.reviewHash, confirmation: 'APPROVE ' + first.reviewHash });
  const second = supervisor.install({ mandate: mandate({ mandateId: 'nightly-audit-2' }), principal: principal(4) });
  assert.throws(() => supervisor.approve({ id: second.id, reviewHash: second.reviewHash, confirmation: 'APPROVE ' + second.reviewHash }), /SUPERVISOR_MANDATE_ALREADY_ACTIVE/);
});

test('an unattended cycle claims, executes and settles work within the mandate', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const log = [];
  const result = await supervisor.cycle({
    scheduler: fakeScheduler(log),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed', detail: { sum: 5 } }) }
  });
  assert.equal(result.suspended, false);
  assert.equal(result.claimed, 1);
  assert.equal(result.settled, 1);
  assert.deepEqual(log.map(l => l.op), ['claim', 'settle']);
  assert.equal(log[0].reviewHash, 'a'.repeat(64));
  assert.equal(supervisor.active().executions, 1);
  assert.equal(supervisor.active().cyclesRun, 1);
});

test('a tool the mandate does not authorize suspends the mandate', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const result = await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'tool.shell', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  assert.equal(result.suspended, true);
  assert.equal(result.reason, 'TOOL_NOT_AUTHORIZED');
  assert.equal(supervisor.active(), null);
  assert.equal(supervisor.inspect(installed.id).state, 'suspended');
});

test('an ambiguous interruption suspends the mandate rather than being resolved', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const result = await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => { throw new Error('WORKER_CRASHED'); } }
  });
  assert.equal(result.suspended, true);
  assert.equal(result.reason, 'AMBIGUOUS_INTERRUPTION');
  assert.equal(supervisor.active(), null);
});

test('a busy item is skipped rather than treated as ambiguity', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const result = await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'busy', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  assert.equal(result.claimed, 0);
  assert.equal(result.suspended, false);
  assert.equal(result.outcome, 'completed');
});

test('the cycle budget stops the mandate', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate({ maxCycles: 1, maxExecutions: 1 }), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const args = {
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  };
  await supervisor.cycle(args);
  await assert.rejects(() => supervisor.cycle(args), /MANDATE_CYCLE_BUDGET_EXHAUSTED/);
  assert.equal(supervisor.inspect(installed.id).state, 'completed');
});

test('the execution budget stops the mandate', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate({ maxExecutions: 1, maxCycles: 5 }), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const args = {
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  };
  await supervisor.cycle(args);
  await assert.rejects(() => supervisor.cycle(args), /MANDATE_EXECUTION_BUDGET_EXHAUSTED/);
});

test('a mandate cannot exceed the parallelism its level permits', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ maxExecutions: 100, maxCycles: 1 }), principal: principal(4) }), /PARALLEL_LIMIT_DENIED/);
});

test('the event chain is hash chained and verifies', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  assert.equal(supervisor.verify().valid, true);
  const events = supervisor.events(50);
  assert.ok(events.some(e => e.kind === 'installed'));
  assert.ok(events.some(e => e.kind === 'approved'));
  assert.ok(events.some(e => e.kind === 'cycle'));
});

test('an expired mandate refuses to run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-'));
  const path = join(dir, 'supervisor.sqlite');
  let time = 1000;
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope, clock: () => time });
  try {
    const installed = supervisor.install({ mandate: mandate({ maxDurationMs: 1000 }), principal: principal(4) });
    supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
    time = 100000;
    await assert.rejects(() => supervisor.cycle({ scheduler: fakeScheduler([]), source: { ready: () => [] }, executor: { execute: async () => ({}) } }), /MANDATE_EXPIRED/);
  } finally { supervisor.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the pump stops at the first idle or suspended cycle', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const report = await supervisor.pump({
    scheduler: fakeScheduler([]),
    source: { ready: () => [] },
    executor: { execute: async () => ({ outcome: 'completed' }) },
    maxCycles: 10
  });
  assert.equal(report.cycles.length, 1);
  assert.equal(report.cycles[0].outcome, 'idle');
});

test('the continuous levels are L4 and L5', () => {
  assert.deepEqual(CONTINUOUS_LEVELS, [4, 5]);
});

test('the CLI refuses an unknown command', () => {
  const result = spawnSync(process.execPath, ['src/autonomy-supervisor-cli.mjs', 'nonsense'], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INVALID_SUPERVISOR_COMMAND/);
});
