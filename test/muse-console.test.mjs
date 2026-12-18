import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { openThreadStore } from '../src/muse/thread-store.mjs';
import { scriptedGateway } from '../src/muse/model-gateway.mjs';
import { createLocalToolExecutor } from '../src/muse/executor.mjs';
import { openMuseConsole } from '../src/muse/console.mjs';
import { createMuse } from '../src/muse/orchestrator.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const tool = { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } };
const respond = { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Done.' };
const approvalPlan = {
  objective: 'measure red blue',
  steps: [tool, { id: 'step-2', kind: 'approval', title: 'Confirm', question: 'Run it?', risk: 'low' }, { ...respond, id: 'step-3' }]
};

function http(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function fixture(t, { plans = [{ objective: 'measure red blue', steps: [tool, respond] }] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-muse-console-'));
  const store = openThreadStore(join(dir, 'muse.sqlite'));
  const muse = createMuse({ store, gateway: scriptedGateway(plans), executor: createLocalToolExecutor() });
  const console_ = await openMuseConsole({ store, muse, scope });
  t.after(async () => { await console_.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, muse, console: console_ };
}

test('the console binds to loopback and serves the thread list', async (t) => {
  const { console: c } = await fixture(t);
  assert.match(c.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const res = await http(c.port, { path: '/' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.match(res.body, /Muse threads/);
});

test('the console refuses a request that is not from loopback', async (t) => {
  const { console: c } = await fixture(t);
  const wrongHost = await http(c.port, { headers: { Host: 'evil.example' } });
  assert.equal(wrongHost.status, 403);
  const withOrigin = await http(c.port, { headers: { Origin: 'http://evil.example' } });
  assert.equal(withOrigin.status, 403);
  const forwarded = await http(c.port, { headers: { 'X-Forwarded-For': '127.0.0.1' } });
  assert.equal(forwarded.status, 403);
});

test('the console refuses a method it does not serve', async (t) => {
  const { console: c } = await fixture(t);
  const res = await http(c.port, { method: 'DELETE' });
  assert.equal(res.status, 405);
});

test('the thread page shows the plan card and the chain status', async (t) => {
  const { console: c, muse } = await fixture(t);
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, { path: '/threads/t1' });
  assert.equal(res.status, 200);
  assert.match(res.body, /Plan and progress/);
  assert.match(res.body, /hash chain verified/);
  assert.match(res.body, /text\.stats/);
});

test('the console escapes what it renders', async (t) => {
  const { console: c, muse } = await fixture(t);
  muse.start(scope, { threadId: 'x1', title: '<script>alert(1)</script>', objective: 'measure <b>red</b>' });
  const res = await http(c.port, { path: '/threads/x1' });
  assert.equal(res.status, 200);
  assert.equal(res.body.includes('<script>alert(1)</script>'), false);
  assert.match(res.body, /&lt;script&gt;/);
  const index = await http(c.port, { path: '/' });
  assert.equal(index.body.includes('<script>alert(1)</script>'), false);
});

test('an unknown thread is not found', async (t) => {
  const { console: c } = await fixture(t);
  const res = await http(c.port, { path: '/threads/missing' });
  assert.equal(res.status, 404);
  const api = await http(c.port, { path: '/api/threads/missing' });
  assert.equal(api.status, 404);
  assert.equal(JSON.parse(api.body).error, 'THREAD_NOT_FOUND');
});

test('the JSON API returns the thread, its turns and its approval', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, { path: '/api/threads/t1' });
  assert.equal(res.status, 200);
  const view = JSON.parse(res.body);
  assert.equal(view.thread.threadId, 't1');
  assert.equal(view.chain.ok, true);
  assert.match(view.approval.approvalId, /^[0-9a-f]{64}$/);
  assert.equal(view.approval.question, 'Run it?');
});

test('a decision without the console token is refused', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId })
  });
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'CONSOLE_TOKEN_REQUIRED');
  assert.equal((await muse.status(scope, 't1')).thread.status, 'waiting');
});

test('the console approves a waiting thread with the exact confirmation', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: JSON.stringify({ approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId })
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).status, 'done');
  assert.equal((await muse.status(scope, 't1')).thread.status, 'done');
});

test('the console refuses a wrong confirmation', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: JSON.stringify({ approvalId: waiting.approvalId, confirmation: 'APPROVE wrong' })
  });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).error, 'INVALID_CONFIRMATION');
  assert.equal((await muse.status(scope, 't1')).thread.status, 'waiting');
});

test('the console denies a waiting thread', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/deny',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: JSON.stringify({ approvalId: waiting.approvalId, confirmation: 'DENY ' + waiting.approvalId })
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).status, 'failed');
  assert.equal((await muse.status(scope, 't1')).thread.status, 'failed');
});

test('the operator page can post a decision as a form', async (t) => {
  const { console: c, muse } = await fixture(t, { plans: [approvalPlan] });
  const waiting = await muse.startAndRun(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const body = new URLSearchParams({ approvalId: waiting.approvalId, confirmation: 'APPROVE ' + waiting.approvalId, token: c.token }).toString();
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).status, 'done');
});

test('the console refuses a body it does not accept', async (t) => {
  const { console: c } = await fixture(t);
  const wrongType = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'text/plain', 'x-console-token': c.token },
    body: 'hello'
  });
  assert.equal(wrongType.status, 415);
  const badJson = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: '{not json'
  });
  assert.equal(badJson.status, 400);
  const tooBig = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/approve',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: JSON.stringify({ pad: 'x'.repeat(70000) })
  });
  assert.equal(tooBig.status, 413);
});

test('the console runs a thread that is still open', async (t) => {
  const { console: c, muse } = await fixture(t);
  muse.start(scope, { threadId: 't1', title: 'Measure', objective: 'measure red blue' });
  const res = await http(c.port, {
    method: 'POST',
    path: '/api/threads/t1/run',
    headers: { 'Content-Type': 'application/json', 'x-console-token': c.token },
    body: '{}'
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).status, 'done');
});

test('the console refuses a configuration it cannot keep', async () => {
  await assert.rejects(() => openMuseConsole({ store: {}, muse: {}, scope }), /INVALID_MUSE_CONSOLE/);
  await assert.rejects(() => openMuseConsole({ store: { thread() {}, threads() {}, turns() {}, verify() {} }, muse: { status() {}, run() {}, resume() {}, reject() {} }, scope, host: '0.0.0.0' }), /INVALID_MUSE_CONSOLE/);
  await assert.rejects(() => openMuseConsole({ store: { thread() {}, threads() {}, turns() {}, verify() {} }, muse: { status() {}, run() {}, resume() {}, reject() {} }, scope: { actor: 'a' } }), /INVALID_MUSE_CONSOLE/);
});
