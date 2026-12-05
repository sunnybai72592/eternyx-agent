import assert from 'node:assert/strict';
import { launchTestDriver, startTestBrowser } from './helpers/browser-driver.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startLocalWeb } from '../src/local-web.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openObjectiveQueue } from '../src/objective-queue.mjs';

const enabled = process.env.GITHUB_ACTIONS === 'true' || process.env.ETERNYX_BROWSER_TEST === '1';
const scope = { actor: 'local-operator', tenant: 'local' };

// A second process owns the running claim. The operator's browser can only
// record a durable cancellation request, which is what this journey verifies.
test('Chrome operator sees a durable cross-process cancellation request and its acknowledgement', { skip: !enabled, timeout: 150000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-browser-')), path = join(dir, 'queue.sqlite');
  // A fixed clock keeps the durable clock high-water consistent between this
  // store and the child process that shares the same database.
  const store = openObjectiveQueue(path, { mode: 'local-rehearsal', clock: () => 1000 });
  let web = null, child = null;
  t.after(async () => {
    try { if (child?.pid) child.kill('SIGKILL'); } catch {}
    try { await web?.close(); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  web = await startLocalWeb({ port: 0, queueStore: store });

  async function request(endpoint, path, method, body, budget, signal) {
    const response = await fetch(endpoint + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(budget)]) : AbortSignal.timeout(budget)
    }).catch(err => { throw Error('WebDriver ' + method + ' ' + path + ' failed within ' + budget + 'ms', { cause: err }); });
    const { value } = await response.json();
    if (!response.ok) throw Error(value?.message ?? 'WebDriver command failed');
    return value;
  }
  const { driver, endpoint, sessionId } = await startTestBrowser(
    () => launchTestDriver('chromedriver', ['--port=0']),
    async endpoint => {
      const value = await request(endpoint, '/session', 'POST', { capabilities: { alwaysMatch: {
        browserName: 'chrome', 'goog:chromeOptions': { args: ['--headless=new', '--disable-dev-shm-usage', '--disable-background-networking'] }
      } } }, 25000, t.signal);
      return value.sessionId;
    },
    { signal: t.signal, onRetry: error => t.diagnostic('Browser bootstrap failed; cleaned up and retrying once: ' + error.message) }
  );
  t.after(() => driver.stop());
  const deadline = performance.now() + 90000;
  async function command(path, method = 'POST', body) {
    const remaining = Math.floor(deadline - performance.now());
    if (method !== 'DELETE' && remaining <= 0) throw Error('Browser acceptance deadline exceeded');
    const budget = method === 'DELETE' ? 3000 : Math.min(10000, remaining);
    return request(endpoint, path, method, body, budget, method === 'DELETE' ? null : t.signal);
  }
  const session = '/session/' + sessionId;
  try {
    const script = (source, ...args) => command(session + '/execute/sync', 'POST', { script: source, args });
    const wait = async source => {
      // Chrome startup and the worker-heavy tests share the runner, so allow a
      // generous budget before failing the journey.
      for (let i = 0; i < 300; i++) {
        if (await script(source)) return;
        await delay(50);
      }
      assert.fail('Timed out waiting for ' + source);
    };
    async function activate(selector, keyboard = false) {
      const element = await command(session + '/element', 'POST', { using: 'css selector', value: selector });
      const id = element['element-6066-11e4-a52e-4f735466cecf'];
      await command(session + '/element/' + id + (keyboard ? '/value' : '/click'), 'POST', keyboard ? { text: '\uE007' } : {});
    }

    // The operator submits an objective for review in the real workspace.
    await command(session + '/url', 'POST', { url: web.origin + '/operations' });
    await wait("return document.querySelector('#status')?.textContent === 'Local runtime ready.'");
    assert.equal(await script("return document.querySelector('#submit-queue').disabled"), false);
    await activate('#submit-queue', true);
    await wait("return document.querySelector('#review').textContent.includes('\"awaiting_review\"')");
    const review = await script("return JSON.parse(document.querySelector('#review').textContent)");
    assert.equal(review.state, 'awaiting_review');
    assert.equal(review.result, null);

    // Authorization requires the exact command bound to this reviewed manifest.
    assert.equal(await script("return document.querySelector('#approve').disabled"), true);
    await activate('#confirm');
    assert.equal(await script("return document.querySelector('#approve').disabled"), true);
    await script("const r=JSON.parse(document.querySelector('#review').textContent),i=document.querySelector('#queue-approval-command');i.value='APPROVE '+r.reviewHash;i.dispatchEvent(new Event('input',{bubbles:true}));");
    assert.equal(await script("return document.querySelector('#approve').disabled"), false);
    await activate('#approve', true);
    await wait("return document.querySelector('#review').textContent.includes('\"approved\"')");

    // A separate process claims the approved objective and holds the claim.
    const moduleUrl = new URL('../src/objective-queue.mjs', import.meta.url).href;
    const script_source = `
      import {writeSync} from 'node:fs';
      import {openObjectiveQueue} from ${JSON.stringify(moduleUrl)};
      const db=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});
      const queue=db.scope(${JSON.stringify(scope)});
      const pending=queue.dispatchNext();
      if(queue.inspect(process.argv[2]).state!=='running')process.exit(2);
      writeSync(1,'claimed');
      process.kill(process.pid,'SIGSTOP');
      const done=await pending;
      writeSync(1,'|state:'+done.state);
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', script_source, path, review.id], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(child, 'exit');
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await Promise.race([once(child.stdout, 'data').then(() => true), exited.then(() => { throw Error('child exited before claiming'); })]);

    await activate('#refresh-queue', true);
    await wait("return document.querySelector('#queue-list').textContent.includes('running')");
    await activate('#queue-list button', true);
    await wait("return document.querySelector('#review').textContent.includes('\"running\"')");
    assert.equal(await script("return document.querySelector('#cancel').disabled"), false);

    // The browser cannot stop the remote worker, so it records a durable request.
    await activate('#cancel', true);
    await wait("return document.querySelector('#queue-list').textContent.includes('Cancellation requested')");
    assert.equal(await script("return document.querySelector('.queue-cancellation').dataset.state"), 'requested');
    assert.equal(await script("return document.querySelector('.queue-cancellation').textContent.includes('not acknowledged')"), true);
    assert.equal(await script("return document.querySelector('#review').textContent.includes('\"running\"')"), true);
    assert.equal(await script("return document.querySelector('#result').textContent.includes('No execution receipt')"), true);

    // The owning process observes the request, stops the worker and acknowledges it.
    child.kill('SIGCONT');
    await exited;
    assert.match(output, /state:cancelled/);
    await activate('#refresh-queue', true);
    await wait("return document.querySelector('.queue-cancellation').dataset.state === 'acknowledged'");
    assert.equal(await script("return document.querySelector('.queue-cancellation').textContent.includes('acknowledged')"), true);
    assert.equal(await script("return document.querySelector('#queue-list').textContent.includes('cancelled')"), true);
    await activate('#queue-list button', true);
    await wait("return document.querySelector('#review').textContent.includes('\"cancelled\"')");
    assert.equal(await script("return document.querySelector('#result').textContent.includes('No execution receipt')"), true);
    assert.equal(await script("return document.querySelector('#approve').disabled"), true);
  } finally {
    try { await command(session, 'DELETE'); }
    finally { await driver.stop(); }
  }
});
