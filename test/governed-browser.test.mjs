import test from 'node:test';
import assert from 'node:assert/strict';
import { createGovernedBrowser, deriveBrowserKey, isGovernedBrowserReceipt, GOVERNED_BROWSER_SCHEMA, GOVERNED_BROWSER_RECEIPT_SCHEMA, GOVERNED_BROWSER_MAX_BYTES } from '../src/governed-browser.mjs';
import { runGovernedBrowserAcceptance, acceptGovernedBrowserEndToEnd } from '../src/governed-browser-acceptance.mjs';
import { createOsSandbox, probeOsSandbox, OS_SANDBOX_PROFILES } from '../src/os-sandbox.mjs';

const linux = process.platform === 'linux';
// The host is asked, not assumed. A host that forbids the namespaces has the
// tools and not the permission, and such a host skips the tests that need
// the kernel; it never passes them.
const probe = linux ? probeOsSandbox({ profile: 'browser' }) : { supported: false, reason: 'OS_SANDBOX_UNSUPPORTED_PLATFORM' };
const confined = linux && probe.supported;
const opts = { skip: confined ? false : 'the governed browser requires a Linux host that permits user namespaces' };
const refusal = { skip: linux ? false : 'the governed browser requires a Linux host' };

const DOCUMENT = '<!doctype html><html><head><title>Governed</title></head><body><h1>Hello</h1><script>window.__eternyxProbe=1;</script></body></html>';
const caller = { actor: 'browser-operator', tenant: 'local' };

function sandbox(limits = {}) {
  return createOsSandbox({
    mode: 'linux-isolated',
    profile: 'browser',
    limits: { cpuSeconds: 30, memoryBytes: 1073741824, openFiles: 512, fileSizeBytes: 10485760, ...limits }
  });
}

function makeBrowser(overrides = {}) {
  return createGovernedBrowser({
    mode: 'offline-rehearsal',
    scope: { actor: 'browser-operator', tenant: 'local' },
    origins: [{ id: 'fixture', paths: ['/page'] }],
    sandbox: sandbox(),
    ...overrides
  });
}

test('a locked browser is refused rather than degraded', () => {
  assert.throws(() => createGovernedBrowser({ mode: 'locked' }), /GOVERNED_BROWSER_LOCKED/);
});

test('an invalid configuration is refused', () => {
  // The configuration is checked without a kernel, so the refusal is the
  // same on every host: the checks come before the host is probed.
  const stub = { launcher: () => ({ program: '/bin/true', args: [] }), describe: () => ({ schema: 'eternyx-os-sandbox-v1' }) };
  assert.throws(() => createGovernedBrowser({ mode: 'offline-rehearsal', scope: { actor: 'a' }, origins: [], sandbox: stub }), /GOVERNED_BROWSER_INVALID_CONFIG/);
  assert.throws(() => createGovernedBrowser({ mode: 'offline-rehearsal', scope: { actor: 'a', tenant: 't' }, origins: [{ id: 'x', paths: ['/page'] }] }), /GOVERNED_BROWSER_INVALID_CONFIG/);
  assert.throws(() => createGovernedBrowser({ mode: 'offline-rehearsal', scope: { actor: 'a', tenant: 't' }, origins: [{ id: 'x', paths: ['/page'] }], sandbox: stub, browserBinary: '/nonexistent-browser' }), /GOVERNED_BROWSER_BINARY_DENIED/);
});

test('the browser profile is declared and the memory limit names the data segment', opts, () => {
  const declared = sandbox().describe();
  assert.equal(declared.profile, 'browser');
  assert.equal(declared.memoryLimit, 'data-segment');
  assert.equal(declared.network, 'none');
  assert.ok(declared.namespaces.includes('net'));
  assert.ok(OS_SANDBOX_PROFILES.includes('browser'));
});

test('an unknown profile is refused', refusal, () => {
  assert.throws(() => createOsSandbox({ mode: 'linux-isolated', profile: 'nonsense' }), /OS_SANDBOX_INVALID_CONFIG/);
});

test('a document is rendered and observed', opts, async () => {
  const browser = makeBrowser();
  const prepared = browser.prepare(caller, { eventId: 'e1', originId: 'fixture', path: '/page', html: DOCUMENT });
  assert.equal(prepared.state, 'awaiting_review');
  assert.equal(prepared.manifest.schema, GOVERNED_BROWSER_SCHEMA);
  assert.equal(prepared.manifest.confinement.profile, 'browser');
  const run = await browser.execute(caller, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
  assert.equal(run.state, 'completed');
  assert.equal(run.result.schema, GOVERNED_BROWSER_RECEIPT_SCHEMA);
  assert.equal(run.result.observation.title, 'Governed');
  assert.equal(isGovernedBrowserReceipt(run.result), true);
});

test('the page cannot run a program', opts, async () => {
  const browser = makeBrowser();
  const prepared = browser.prepare(caller, { eventId: 'e2', originId: 'fixture', path: '/page', html: DOCUMENT });
  const run = await browser.execute(caller, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
  assert.equal(run.result.observation.marker, 'undefined');
  assert.equal(run.result.scriptsExecuted, false);
  assert.equal(run.result.networkUsed, false);
});

test('the kernel applied the declared limits', opts, async () => {
  const browser = makeBrowser();
  const prepared = browser.prepare(caller, { eventId: 'e3', originId: 'fixture', path: '/page', html: DOCUMENT });
  const run = await browser.execute(caller, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
  assert.ok(run.result.kernel);
  assert.equal(run.result.kernel.limits.data.soft, '1073741824');
  assert.equal(run.result.kernel.limits.openFiles.soft, '512');
  assert.notEqual(run.result.kernel.namespaces.net, null);
});

test('the confinement is committed to the review hash', opts, () => {
  const tight = makeBrowser({ sandbox: sandbox({ openFiles: 64 }) });
  const loose = makeBrowser({ sandbox: sandbox({ openFiles: 512 }) });
  const one = tight.prepare(caller, { eventId: 'a', originId: 'fixture', path: '/page', html: DOCUMENT });
  const two = loose.prepare(caller, { eventId: 'b', originId: 'fixture', path: '/page', html: DOCUMENT });
  assert.notEqual(one.reviewHash, two.reviewHash);
  assert.equal(one.manifest.confinement.limits.openFiles, 64);
});

test('the render key is derived and a replay is the same render', opts, () => {
  const browser = makeBrowser();
  const first = browser.prepare(caller, { eventId: 'e4', originId: 'fixture', path: '/page', html: DOCUMENT });
  const second = browser.prepare(caller, { eventId: 'e4', originId: 'fixture', path: '/page', html: DOCUMENT });
  assert.equal(first.id, second.id);
  assert.equal(first.manifest.idempotencyKey, deriveBrowserKey({ scope: caller, originId: 'fixture', path: '/page', documentHash: first.manifest.documentHash }));
});

test('an unapproved render is refused', opts, async () => {
  const browser = makeBrowser();
  const prepared = browser.prepare(caller, { eventId: 'e5', originId: 'fixture', path: '/page', html: DOCUMENT });
  await assert.rejects(() => browser.execute(caller, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE wrong' }), /GOVERNED_BROWSER_APPROVAL_REQUIRED/);
  await assert.rejects(() => browser.execute(caller, { id: prepared.id, reviewHash: '0'.repeat(64), confirmation: 'APPROVE ' + '0'.repeat(64) }), /GOVERNED_BROWSER_APPROVAL_REQUIRED/);
});

test('an undeclared origin, path, scope or oversized document is refused', opts, () => {
  const browser = makeBrowser();
  assert.throws(() => browser.prepare(caller, { eventId: 'x', originId: 'unknown', path: '/page', html: DOCUMENT }), /GOVERNED_BROWSER_ORIGIN_DENIED/);
  assert.throws(() => browser.prepare(caller, { eventId: 'x', originId: 'fixture', path: '/other', html: DOCUMENT }), /GOVERNED_BROWSER_PATH_DENIED/);
  assert.throws(() => browser.prepare({ actor: 'other', tenant: 'local' }, { eventId: 'x', originId: 'fixture', path: '/page', html: DOCUMENT }), /GOVERNED_BROWSER_SCOPE_DENIED/);
  assert.throws(() => browser.prepare(caller, { eventId: 'x', originId: 'fixture', path: '/page', html: 'a'.repeat(GOVERNED_BROWSER_MAX_BYTES + 1) }), /GOVERNED_BROWSER_DOCUMENT_LIMIT/);
});

test('a receipt without the required shape is not a receipt', () => {
  assert.equal(isGovernedBrowserReceipt(null), false);
  assert.equal(isGovernedBrowserReceipt({ schema: GOVERNED_BROWSER_RECEIPT_SCHEMA }), false);
  assert.equal(isGovernedBrowserReceipt({ schema: GOVERNED_BROWSER_RECEIPT_SCHEMA, reviewHash: '0'.repeat(64), documentHash: '0'.repeat(64), resultHash: '0'.repeat(64), originId: 'fixture', path: '/page', scriptsExecuted: true, networkUsed: false, confinement: {}, observation: {} }), false);
});

test('the acceptance suite skips a host that cannot confine and never passes it', async () => {
  const report = await runGovernedBrowserAcceptance({ probe: { supported: false, reason: 'OS_SANDBOX_NAMESPACE_REFUSED' } });
  assert.equal(report.skipped, true);
  assert.equal(report.passed, false);
  assert.equal(report.reason, 'OS_SANDBOX_NAMESPACE_REFUSED');
  assert.equal(report.evidence.kernelConfinementExercised, false);
  assert.equal(report.evidence.modelCalls, 0);
});

test('the acceptance suite passes on a host that can confine', opts, async () => {
  const report = await acceptGovernedBrowserEndToEnd({});
  assert.equal(report.state, 'passed');
  assert.equal(report.acceptance.stages.length, 9);
  for (const stage of report.acceptance.stages) assert.equal(stage.state, 'passed', JSON.stringify(stage));
  assert.equal(report.acceptance.evidence.kernelConfinementExercised, true);
  assert.equal(report.acceptance.evidence.filesystemConfinementExercised, false);
  assert.equal(report.acceptance.evidence.networkExercised, false);
  assert.equal(report.acceptance.evidence.hostedVerified, false);
  assert.equal(report.acceptance.evidence.modelCalls, 0);
});
