import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAgentPolicyStore } from '../src/agent-policy-store.mjs';
import { openAgentRunJournal } from '../src/agent-run-journal.mjs';
import { openCostLedger } from '../src/cost-ledger.mjs';
import { measureAgentAutonomy } from '../src/agent-autonomy-status.mjs';

const scope = { actor: 'local-operator', tenant: 'local' };
const policy = { policyId: 'ops-sum', objective: 'Add two lists', authorizedTools: ['math.sum'], maxCalls: 3, maxDurationMs: 60000 };

function dir(t) {
  const d = mkdtempSync(join(tmpdir(), 'eternyx-autonomy-status-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test('with nothing configured the snapshot reports every source unavailable', () => {
  const snapshot = measureAgentAutonomy({ env: {}, scope, clock: () => 1000 });
  assert.equal(snapshot.schema, 'eternyx-agent-autonomy-status-v1');
  assert.equal(snapshot.budgetOpen, false);
  assert.equal(snapshot.resumableRuns, null);
  assert.equal(snapshot.policy.available, false);
  assert.match(snapshot.policy.reason, /ETERNYX_AGENT_POLICY_STORE is not set/);
  assert.equal(snapshot.journal.available, false);
  assert.equal(snapshot.ledger.available, false);
});

test('an active policy with budget left reads as an open budget', (t) => {
  const d = dir(t);
  const path = join(d, 'policy.sqlite');
  const store = openAgentPolicyStore(path, { mode: 'local-rehearsal', scope });
  const installed = store.install({ policy });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  store.authorize({ id: 'c1', name: 'math.sum', arguments: { values: [1] } });
  store.close();

  const snapshot = measureAgentAutonomy({ env: { ETERNYX_AGENT_POLICY_STORE: path }, scope });
  assert.equal(snapshot.policy.available, true);
  assert.equal(snapshot.policy.state, 'active');
  assert.equal(snapshot.policy.active.calls, 1);
  assert.equal(snapshot.policy.active.remaining, 2);
  assert.equal(snapshot.policy.verify, true);
  assert.equal(snapshot.budgetOpen, true);
});

test('a policy that spent its whole budget is not an open budget', (t) => {
  const d = dir(t);
  const path = join(d, 'policy.sqlite');
  const store = openAgentPolicyStore(path, { mode: 'local-rehearsal', scope });
  const installed = store.install({ policy: { ...policy, maxCalls: 1 } });
  store.approve({ id: installed.id, reviewHash: installed.reviewHash, confirmation: 'APPROVE ' + installed.reviewHash });
  store.authorize({ id: 'c1', name: 'math.sum', arguments: { values: [1] } });
  store.close();

  const snapshot = measureAgentAutonomy({ env: { ETERNYX_AGENT_POLICY_STORE: path }, scope });
  assert.equal(snapshot.policy.state, 'idle');
  assert.equal(snapshot.budgetOpen, false);
});

test('journal and ledger compose into one snapshot', (t) => {
  const d = dir(t);
  const journalPath = join(d, 'runs.sqlite');
  const ledgerPath = join(d, 'cost.sqlite');
  const journal = openAgentRunJournal(journalPath, { mode: 'local-rehearsal', scope });
  journal.save('run_1', { objective: 'Add two lists', checkpoint: { messages: [], turns: [], receipts: [], refusals: [], quarantines: [], seenIds: [], grantIds: [], proposedCount: 0, final: null, ledgerOutcomes: [] }, state: 'running' });
  journal.close();
  const ledger = openCostLedger(ledgerPath);
  ledger.openMission(scope, 'agent-policy-x', 2000);
  ledger.reserve(scope, 'agent-policy-x', 2000);
  ledger.charge(scope, 'agent-policy-x', 400);
  ledger.closeMission(scope, 'agent-policy-x', 0);
  ledger.close();

  const snapshot = measureAgentAutonomy({
    env: { ETERNYX_AGENT_RUN_JOURNAL: journalPath, ETERNYX_AGENT_COST_LEDGER: ledgerPath }, scope
  });
  assert.equal(snapshot.journal.available, true);
  assert.equal(snapshot.journal.runs, 1);
  assert.equal(snapshot.resumableRuns, 1);
  assert.equal(snapshot.journal.resumable[0].runId, 'run_1');
  assert.equal(snapshot.journal.verify, true);
  assert.equal(snapshot.ledger.available, true);
  assert.equal(snapshot.ledger.spentMicro, 400);
  assert.equal(snapshot.ledger.missions, 1);
});

test('a configured path with no store is unavailable and is never created', (t) => {
  const d = dir(t);
  const missing = join(d, 'absent.sqlite');
  const snapshot = measureAgentAutonomy({ env: { ETERNYX_AGENT_RUN_JOURNAL: missing }, scope });
  assert.equal(snapshot.journal.available, false);
  assert.match(snapshot.journal.reason, /no store exists/);
  assert.equal(existsSync(missing), false);
});

test('a relative path is refused without touching disk', () => {
  const snapshot = measureAgentAutonomy({ env: { ETERNYX_AGENT_POLICY_STORE: 'relative.sqlite' }, scope });
  assert.equal(snapshot.policy.available, false);
  assert.match(snapshot.policy.reason, /not an absolute path/);
});
