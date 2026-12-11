import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openObjectiveRuntime } from '../src/objective-runtime.mjs';
import { openCostLedger, MICRO } from '../src/cost-ledger.mjs';
import { openExpectationContract } from '../src/expectation-contract.mjs';
import { openAuditChain } from '../src/audit-chain.mjs';
import { openMissionConsole } from '../src/mission-console.mjs';
import { openMissionConsoleHost } from '../src/mission-console-host.mjs';
import { startLocalWeb } from '../src/local-web.mjs';

const scope = { actor: 'console-operator', tenant: 'local' };
const MISSION = 'mission-web';
const sha = value => createHash('sha256').update(value).digest('hex');

function mandate() {
  return {
    mandateId: MISSION,
    objective: 'drain the queue',
    level: 5,
    authorizedTools: ['reader'],
    maxCycles: 10,
    maxExecutions: 50,
    maxDurationMs: 600000,
    productionAccess: false,
    externalTransactions: false
  };
}

function observed() {
  return {
    facts: {
      toolsUsed: ['reader'],
      executions: 3,
      cycles: 2,
      durationMs: 1200,
      productionActions: 0,
      externalActions: 0,
      escalationReasons: [],
      actionsSettled: true,
      ended: 'completed'
    },
    evidence: {
      supervisor: { headHash: 'a'.repeat(64), entries: 3 },
      ledger: { headHash: 'b'.repeat(64), entries: 2 },
      escalation: { headHash: 'a'.repeat(64), entries: 1 }
    }
  };
}

const BOUNDS = { maxSteps: 16, maxStepMs: 1000, maxTotalMs: 60000, maxToolCalls: 32 };
const KEY = Buffer.from('console-web-test-key-0123456789abcdef', 'utf8');

// A real set of stores on disk, with a real console over them.
function world() {
  const root = mkdtempSync(join(tmpdir(), 'eternyx-console-web-'));
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const runtime = openObjectiveRuntime(join(root, 'runtime.db'), { mode: 'offline-review', scope, clock: now, runId: MISSION });
  const ledger = openCostLedger(join(root, 'ledger.db'), { clock: now });
  const contracts = openExpectationContract(join(root, 'contracts.db'), { mode: 'local-rehearsal', scope, clock: now });
  const chain = openAuditChain(join(root, 'chain.db'), { key: KEY, clock: now });
  runtime.openRun({
    objective: 'drain the queue',
    criteria: [{ id: 'queue-empty', statement: 'the queue is empty at the end' }],
    bounds: BOUNDS,
    plan: { steps: ['read the queue'] }
  });
  const policy = chain.append(scope, 'policy.set', { policyId: 'policy-1', rule: 'reads only' }, { missionId: MISSION });
  const approval = chain.append(scope, 'mandate.approved', { decisionId: 'approval-1', action: 'approved the mandate', reason: 'the operator asked for it', refs: [policy.seq] }, { missionId: MISSION });
  chain.append(scope, 'action.performed', { decisionId: 'action-1', action: 'read the queue', tool: 'reader', outcome: 'ok', reason: 'the mandate required it', refs: [approval.seq] }, { missionId: MISSION });
  for (let index = 1; index <= 2; index += 1) {
    runtime.commit(MISSION, { id: `step-${index}`, kind: 'act', plannedAgainst: runtime.stateHash(MISSION), plan: { attempt: index }, result: { ok: true, toolCalls: 1 } });
  }
  ledger.openMission(scope, MISSION, 5 * MICRO);
  ledger.reserve(scope, MISSION, 2 * MICRO);
  ledger.settle(scope, MISSION, 1 * MICRO);
  const contract = contracts.state({ mandate: mandate(), reviewHash: sha('review-web') });
  contracts.settle({ id: contract.id, observed: observed() });
  const console_ = openMissionConsole({ runtime, ledger, contracts, chain }, { mode: 'local-rehearsal', scope });
  const paths = {
    runtimePath: join(root, 'runtime.db'),
    ledgerPath: join(root, 'ledger.db'),
    contractPath: join(root, 'contracts.db'),
    chainPath: join(root, 'chain.db')
  };
  return {
    root,
    paths,
    console_,
    close: () => { runtime.close(); ledger.close(); contracts.close(); chain.close(); rmSync(root, { recursive: true, force: true }); }
  };
}

async function fixture(t, options = {}) {
  const server = await startLocalWeb({ port: 0, ...options });
  t.after(() => server.close());
  const { token } = await (await fetch(server.origin + '/api/session')).json();
  const post = (path, body, overrides = {}) => fetch(server.origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: server.origin, 'X-Eternyx-Token': token, ...overrides },
    body: JSON.stringify(body)
  });
  return { server, token, post };
}

test('the console page and its script are served under the workspace boundary', async t => {
  const { server } = await fixture(t);
  const page = await fetch(server.origin + '/missions');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /id="personalization"/);
  assert.match(html, /The promise, the progress and the reason/);
  for (const id of ['mission-select', 'promise', 'progress', 'cost', 'outcome', 'unknowns', 'evidence', 'ask']) assert.ok(html.includes('id="' + id + '"'));
  assert.equal((await fetch(server.origin + '/missions.js')).status, 200);
});

test('the console is not enabled without a console and says so', async t => {
  const { server, post } = await fixture(t);
  const session = await (await fetch(server.origin + '/api/session')).json();
  assert.equal(session.missionsEnabled, false);
  const response = await post('/api/missions', {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'MISSION_CONSOLE_DISABLED');
});

test('the console endpoints require the session token and the loopback origin', async t => {
  const { server } = await fixture(t);
  const foreign = await fetch(server.origin + '/api/missions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.test', 'X-Eternyx-Token': 'x' },
    body: '{}'
  });
  assert.equal(foreign.status, 403);
  const unauthenticated = await fetch(server.origin + '/api/missions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: server.origin },
    body: '{}'
  });
  assert.equal(unauthenticated.status, 403);
});

test('the console is refused to the account preview', async t => {
  const w = world();
  t.after(() => w.close());
  await assert.rejects(
    () => startLocalWeb({ port: 0, accountOptions: { issuer: 'https://example.test', audience: 'test', clientId: 'x', clientSecret: 'y' }, missionConsole: w.console_ }),
    /ACCOUNT_PREVIEW_ISOLATION/
  );
});

test('a console that is not a console is refused at startup', async t => {
  await assert.rejects(() => startLocalWeb({ port: 0, missionConsole: { view: 'nope' } }), /INVALID_MISSION_CONSOLE_CONFIG/);
});

test('the web console shows the promise, the progress and the reason together', async t => {
  const w = world();
  t.after(() => w.close());
  const { server, post } = await fixture(t, { missionConsole: w.console_ });
  const session = await (await fetch(server.origin + '/api/session')).json();
  assert.equal(session.missionsEnabled, true);
  const missions = await (await post('/api/missions', {})).json();
  assert.deepEqual(missions.missions, [MISSION]);
  const view = await (await post('/api/mission/view', { missionId: MISSION })).json();
  assert.equal(view.schema, 'eternyx-mission-console-v1');
  assert.equal(view.promise.attempt, w.console_.view({ missionId: MISSION }).promise.attempt);
  assert.equal(view.progress.steps.done, 2);
  assert.equal(view.cost.spentMicro, 1 * MICRO);
  assert.ok(view.decisions.length > 0);
  assert.equal(view.derivedFrom, 'the recorded state only');
});

test('a refusal reaches the browser by name rather than as a generic failure', async t => {
  const w = world();
  t.after(() => w.close());
  const { post } = await fixture(t, { missionConsole: w.console_ });
  const unknown = await post('/api/mission/view', { missionId: 'never-run' });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, 'CONSOLE_MISSION_UNKNOWN');
  const malformed = await post('/api/mission/view', { missionId: MISSION, extra: 1 });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'INVALID_CONSOLE_REQUEST');
});

test('the question endpoint answers only what the record supports', async t => {
  const w = world();
  t.after(() => w.close());
  const { post } = await fixture(t, { missionConsole: w.console_ });
  const refused = await (await post('/api/mission/ask', { missionId: MISSION, decisionId: 'action-1', question: 'was it the right thing to do' })).json();
  assert.equal(refused.answerable, false);
  assert.ok(refused.refusedKinds.includes('was-it-right'));
  const answered = await (await post('/api/mission/ask', { missionId: MISSION, decisionId: 'action-1', question: 'why did you do that' })).json();
  // The record still cannot settle the question: every actor in the chain is a
  // label rather than an authenticated principal, so the answer is cited and
  // the caveat is shown beside it.
  assert.equal(answered.answerable, false);
  assert.deepEqual(answered.refusedKinds, []);
  const recorded = answered.answer.filter(sentence => sentence.kind === 'recorded');
  assert.ok(recorded.length > 0);
  for (const sentence of recorded) assert.ok(sentence.cites.length > 0);
});

test('the host refuses to open a store that is not already on disk', () => {
  const host = openMissionConsoleHost({});
  assert.equal(host.console, null);
  assert.equal(host.reason, 'MISSION_CONSOLE_NOT_CONFIGURED');
  const missing = openMissionConsoleHost({
    runtimePath: '/nonexistent/runtime.db',
    ledgerPath: '/nonexistent/ledger.db',
    contractPath: '/nonexistent/contracts.db',
    chainPath: '/nonexistent/chain.db',
    key: KEY
  });
  assert.equal(missing.console, null);
  assert.equal(missing.reason, 'MISSION_CONSOLE_STORE_MISSING');
});

test('the host opens a console over the stores that are on disk', () => {
  const w = world();
  try {
    const host = openMissionConsoleHost({ ...w.paths, key: KEY, scope });
    assert.ok(host.console);
    assert.equal(host.reason, null);
    assert.deepEqual(host.console.missions(), [MISSION]);
    host.close();
  } finally {
    w.close();
  }
});
