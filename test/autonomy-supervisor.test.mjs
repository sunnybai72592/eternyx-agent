import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { openAutonomySupervisor, CONTINUOUS_LEVELS } from '../src/autonomy-supervisor.mjs';
import { openCostLedger } from '../src/cost-ledger.mjs';
import { createPrincipalAuthority } from '../src/principal.mjs';
import { DatabaseSync } from 'node:sqlite';

const scope = { actor: 'local-operator', tenant: 'local' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-'));
  const path = join(dir, 'supervisor.sqlite');
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope });
  t.after(() => { supervisor.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, supervisor };
}

// A fixture that also binds the authoritative cost ledger, for priced mandates.
function costFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-cost-'));
  const path = join(dir, 'supervisor.sqlite');
  const ledger = openCostLedger(join(dir, 'cost.sqlite'));
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope, costLedger: ledger });
  t.after(() => { supervisor.close(); ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, ledger, supervisor };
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

// --- the money bound -------------------------------------------------------

test('a mandate is unpriced by default and carries no cost budget', t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  assert.equal(installed.priced, false);
  assert.equal(installed.costMicro, 0);
  assert.equal(installed.costRemainingMicro, 0);
});

test('the two cost keys must appear together', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ maxCostMicro: 1000 }), principal: principal(4) }), /INVALID_MANDATE/);
  assert.throws(() => supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100 }), principal: principal(4) }), /INVALID_MANDATE/);
});

test('a priced mandate must carry a ceiling at least as large as one execution', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ costPerExecutionMicro: 500, maxCostMicro: 400 }), principal: principal(4) }), /INVALID_MANDATE_COST/);
});

test('the cost bounds must be integers within the supervisor limits', t => {
  const { supervisor } = fixture(t);
  assert.throws(() => supervisor.install({ mandate: mandate({ costPerExecutionMicro: 0, maxCostMicro: 100 }), principal: principal(4) }), /INVALID_MANDATE_COST/);
  assert.throws(() => supervisor.install({ mandate: mandate({ costPerExecutionMicro: 1.5, maxCostMicro: 100 }), principal: principal(4) }), /INVALID_MANDATE_COST/);
  assert.throws(() => supervisor.install({ mandate: mandate({ costPerExecutionMicro: 1, maxCostMicro: 1000000001 }), principal: principal(4) }), /INVALID_MANDATE_COST/);
});

test('a priced mandate reports its cost state', t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100, maxCostMicro: 1000 }), principal: principal(4) });
  assert.equal(installed.priced, true);
  assert.equal(installed.costMicro, 0);
  assert.equal(installed.costRemainingMicro, 1000);
});

test('a priced mandate charges the cost ledger per execution and settles on completion', async t => {
  const { supervisor, ledger } = costFixture(t);
  const installed = supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100, maxCostMicro: 300, maxExecutions: 10, maxCycles: 10 }), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });

  // Approval opens and reserves the whole ceiling in the ledger.
  const missions = ledger.missions(scope);
  assert.equal(missions.length, 1);
  assert.equal(missions[0].missionId, 'autonomy-mandate-' + installed.id);
  assert.equal(missions[0].ceilingMicro, 300);
  assert.equal(missions[0].reservedMicro, 300);
  assert.equal(missions[0].settledMicro, 0);

  const args = {
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  };
  await supervisor.cycle(args);
  assert.equal(supervisor.inspect(installed.id).costMicro, 100);
  assert.equal(ledger.state(scope, 'autonomy-mandate-' + installed.id).settledMicro, 100);

  await supervisor.cycle(args);
  assert.equal(supervisor.inspect(installed.id).costMicro, 200);
  assert.equal(ledger.state(scope, 'autonomy-mandate-' + installed.id).settledMicro, 200);

  await supervisor.cycle(args);
  assert.equal(supervisor.inspect(installed.id).costMicro, 300);
  // The ceiling is now spent, so the next cycle completes the mandate.
  await assert.rejects(() => supervisor.cycle(args), /MANDATE_COST_BUDGET_EXHAUSTED/);
  assert.equal(supervisor.inspect(installed.id).state, 'completed');

  // The mission was closed with no new settlement and the unused remainder
  // released, so the ledger's own total matches the supervisor's spend.
  const closed = ledger.state(scope, 'autonomy-mandate-' + installed.id);
  assert.equal(closed.state, 'settled');
  assert.equal(closed.reservedMicro, 0);
  assert.equal(closed.settledMicro, 300);
  assert.equal(supervisor.verify().valid, true);
});

test('a failed execution is still charged once', async t => {
  const { supervisor, ledger } = costFixture(t);
  const installed = supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100, maxCostMicro: 500 }), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const result = await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'failed', detail: { error: 'BOOM' } }) }
  });
  assert.equal(result.suspended, true);
  assert.equal(result.reason, 'WORK_DEAD_LETTERED');
  assert.equal(supervisor.inspect(installed.id).costMicro, 100);
  assert.equal(ledger.state(scope, 'autonomy-mandate-' + installed.id).settledMicro, 100);
});

test('a priced mandate claims at most as many executions as the money allows', async t => {
  const { supervisor, ledger } = costFixture(t);
  const installed = supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100, maxCostMicro: 250, maxExecutions: 10, maxCycles: 10 }), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  const ready = [
    { id: 'w1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' },
    { id: 'w2', reviewHash: 'b'.repeat(64), tool: 'math.sum', store: 'objectives' },
    { id: 'w3', reviewHash: 'c'.repeat(64), tool: 'math.sum', store: 'objectives' }
  ];
  const result = await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => ready },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  // 250 micro-USD at 100 per execution leaves room for two, not three.
  assert.equal(result.claimed, 2);
  assert.equal(result.settled, 2);
  assert.equal(supervisor.inspect(installed.id).costMicro, 200);
  assert.equal(ledger.state(scope, 'autonomy-mandate-' + installed.id).settledMicro, 200);
  await assert.rejects(() => supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => ready },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  }), /MANDATE_COST_BUDGET_EXHAUSTED/);
});

test('an approval whose ledger binding fails is reverted to awaiting_review', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-ledgerfail-'));
  const path = join(dir, 'supervisor.sqlite');
  // A ledger whose reserve always refuses, standing in for an exhausted or
  // unavailable ledger.
  const refusing = {
    openMission: () => ({ missionId: 'x', state: 'open' }),
    reserve: () => { throw new Error('COST_LIMIT_EXCEEDED'); },
    charge: () => ({}),
    closeMission: () => ({})
  };
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope, costLedger: refusing });
  t.after(() => { supervisor.close(); rmSync(dir, { recursive: true, force: true }); });
  const installed = supervisor.install({ mandate: mandate({ costPerExecutionMicro: 100, maxCostMicro: 500 }), principal: principal(4) });
  assert.throws(() => supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash }), /COST_LIMIT_EXCEEDED/);
  assert.equal(supervisor.inspect(installed.id).state, 'awaiting_review');
  assert.equal(supervisor.active(), null);
  assert.ok(supervisor.events(50).some(e => e.kind === 'approval_reverted'));
  assert.equal(supervisor.verify().valid, true);
});

test('a cost ledger binding is validated at open', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-badledger-'));
  const path = join(dir, 'supervisor.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => openAutonomySupervisor(path, { mode: 'local-rehearsal', scope, costLedger: {} }), /INVALID_COST_LEDGER_BINDING/);
});

test('an unpriced mandate does not touch the cost ledger', async t => {
  const { supervisor, ledger } = costFixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'math.sum', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  assert.equal(ledger.missions(scope).length, 0);
  assert.equal(supervisor.inspect(installed.id).costMicro, 0);
});

test('a v1 supervisor store is migrated to v2 without losing its mandate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-migrate-'));
  const path = join(dir, 'supervisor.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Build a v1-shaped file by hand: the same tables without cost_micro.
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE supervisor_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
    "INSERT INTO supervisor_meta VALUES(1,'{\"actor\":\"local-operator\",\"tenant\":\"local\"}',0,'" + '0'.repeat(64) + "');" +
    'CREATE TABLE mandates(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,' +
    "state TEXT NOT NULL CHECK(state IN ('awaiting_review','active','suspended','completed','expired'))," +
    'installed_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,cycles_run INTEGER NOT NULL DEFAULT 0,executions INTEGER NOT NULL DEFAULT 0,consecutive_failures INTEGER NOT NULL DEFAULT 0,last_hash TEXT) STRICT;' +
    'CREATE TABLE supervisor_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,mandate_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;' +
    'PRAGMA application_id=1163152766; PRAGMA user_version=1;');
  db.close();
  const migrated = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope });
  t.after(() => migrated.close());
  assert.equal(migrated.verify().valid, true);
  const installed = migrated.install({ mandate: mandate(), principal: principal(4) });
  assert.equal(installed.costMicro, 0);
  assert.equal(installed.priced, false);
});

test('the supervisor resumes a suspended mandate with a typed confirmation and a reason', async t => {
  const { supervisor } = fixture(t);
  const installed = supervisor.install({ mandate: mandate(), principal: principal(4) });
  supervisor.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  await supervisor.cycle({
    scheduler: fakeScheduler([]),
    source: { ready: () => [{ id: 'work-1', reviewHash: 'a'.repeat(64), tool: 'tool.shell', store: 'objectives' }] },
    executor: { execute: async () => ({ outcome: 'completed' }) }
  });
  assert.equal(supervisor.inspect(installed.id).state, 'suspended');
  assert.throws(() => supervisor.resume({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'RESUME', reason: 'fixed' }), /SUPERVISOR_APPROVAL_REQUIRED/);
  assert.throws(() => supervisor.resume({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'RESUME ' + installed.reviewHash, reason: '' }), /INVALID_MANDATE_RESUME/);
  const resumed = supervisor.resume({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'RESUME ' + installed.reviewHash, reason: 'tool authorized' });
  assert.equal(resumed.state, 'active');
  assert.equal(supervisor.active().id, installed.id);
});

test('the CLI resumes a suspended mandate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-supervisor-cli-resume-'));
  const path = join(dir, 'supervisor.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, ETERNYX_AUTONOMY_SUPERVISOR_PATH: path };
  const run = args => spawnSync(process.execPath, ['src/autonomy-supervisor-cli.mjs', ...args], { cwd: process.cwd(), encoding: 'utf8', env });
  const mandateFile = join(dir, 'mandate.json');
  const principalFile = join(dir, 'principal.json');
  writeFileSync(mandateFile, JSON.stringify(mandate()));
  writeFileSync(principalFile, JSON.stringify(principal(4)));
  const installed = JSON.parse(run(['install', '--mandate', mandateFile, '--principal', principalFile]).stdout);
  assert.equal(installed.state, 'awaiting_review');
  run(['approve', '--id', installed.id, '--review-hash', installed.reviewHash, '--confirmation', 'APPROVE ' + installed.reviewHash]);
  // Suspend through the store API, then resume through the CLI.
  const supervisor = openAutonomySupervisor(path, { mode: 'local-rehearsal', scope });
  supervisor.suspend(installed.id, 'operator pause');
  supervisor.close();
  const resumed = run(['resume', '--id', installed.id, '--review-hash', installed.reviewHash, '--confirmation', 'RESUME ' + installed.reviewHash, '--reason', 'checked']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).state, 'active');
  // A resume without a reason is refused.
  const missing = run(['resume', '--id', installed.id, '--review-hash', installed.reviewHash, '--confirmation', 'RESUME ' + installed.reviewHash]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /INVALID_SUPERVISOR_COMMAND/);
});
