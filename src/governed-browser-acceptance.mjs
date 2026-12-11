// The governed browser acceptance.
//
// This suite asks the browser the questions a person would ask of a claim
// that "the browser is confined": does it run inside a real namespace, does
// the kernel apply the limits that were declared, can it see the host's
// processes, does it have a network at all, can the page run a script, and
// can the page change what the operator is shown.
//
// Every assertion is a measurement. The confinement is read out of the
// host's procfs — the kernel's own answer about the limits it applied and
// about the namespace it moved the process into — and not out of this
// repository's word about itself.
//
// The browser is measured the way the operator uses it: a document is
// rendered, the result is observed through the inspector, and the receipt
// is checked for the things it is supposed to carry.
//
// A host that forbids the namespaces is skipped and never passed: the
// confinement is the kernel's, and a host that does not permit it has
// neither proved nor disproved anything.
//
// What this does not close: the filesystem is not pivoted, so the browser
// can still read what the operator can read. The browser profile keeps the
// operator's uid inside the user namespace, so that namespace is a weaker
// boundary there than in the program profile. The browser is not an egress
// path — it has no route out, and fetching is the external action
// surface's job. And the suite exercises a loopback fixture and a
// data document; no public origin was contacted and no model was called.
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import {
  GOVERNED_BROWSER_SCHEMA,
  GOVERNED_BROWSER_RECEIPT_SCHEMA,
  GOVERNED_BROWSER_MAX_BYTES,
  createGovernedBrowser,
  deriveBrowserKey,
  isGovernedBrowserReceipt,
  readProcessLimits,
  readProcessNamespace
} from './governed-browser.mjs';
import { createOsSandbox, probeOsSandbox } from './os-sandbox.mjs';

export const GOVERNED_BROWSER_ACCEPTANCE_SCHEMA = 'eternyx-governed-browser-acceptance-v1';

const deny = code => { throw Error(code); };

async function stage(id, fn) {
  try {
    const detail = await fn();
    return { id, state: 'passed', detail: detail ?? null };
  } catch (error) {
    return { id, state: 'failed', detail: { reason: error instanceof Error ? error.message : String(error) } };
  }
}

// The document the suite renders.
//
// The page contains a script that would set a marker if it ran. The marker
// staying absent is the measurement that the page's own program never
// executed, and it is checked by the browser module itself and by the suite.
const DOCUMENT = '<!doctype html><html><head><title>Governed</title></head><body><h1>Hello</h1><p>Body text.</p><script>window.__eternyxProbe=1;</script><a href="/elsewhere">link</a></body></html>';

function browserSandbox(limits = {}) {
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
    sandbox: browserSandbox(),
    ...overrides
  });
}

export async function runGovernedBrowserAcceptance({ probe = null } = {}) {
  const stages = [];

  // A host that cannot confine is reported, not failed.
  const host = probe ?? probeOsSandbox({ profile: 'browser' });
  if (!host.supported) {
    return {
      schema: GOVERNED_BROWSER_ACCEPTANCE_SCHEMA,
      passed: false,
      skipped: true,
      reason: host.reason,
      stages,
      evidence: {
        kernelConfinementExercised: false,
        networkExercised: false,
        filesystemConfinementExercised: false,
        hostedVerified: false,
        modelCalls: 0
      }
    };
  }

  // 1. The confinement is declared, and the declaration includes the profile
  //    the browser needs.
  stages.push(await stage('the-confinement-is-declared-before-anything-runs', async () => {
    const sandbox = browserSandbox();
    const declared = sandbox.describe();
    if (declared.schema !== 'eternyx-os-sandbox-v1') deny('GOVERNED_BROWSER_SCHEMA_MISMATCH');
    if (declared.profile !== 'browser') deny('GOVERNED_BROWSER_PROFILE_MISSING');
    if (declared.memoryLimit !== 'data-segment') deny('GOVERNED_BROWSER_MEMORY_LIMIT_MISSING');
    if (declared.network !== 'none') deny('GOVERNED_BROWSER_NETWORK_DECLARED');
    if (!declared.namespaces.includes('net') || !declared.namespaces.includes('pid')) deny('GOVERNED_BROWSER_NAMESPACE_MISSING');
    return { profile: declared.profile, memoryLimit: declared.memoryLimit, namespaces: declared.namespaces, limits: declared.limits };
  }));

  // 2. A document is rendered and the result is observed.
  stages.push(await stage('a-governed-browser-renders-and-observes-a-document', async () => {
    const browser = makeBrowser();
    const prepared = browser.prepare({ actor: 'browser-operator', tenant: 'local' }, { eventId: 'event-1', originId: 'fixture', path: '/page', html: DOCUMENT });
    if (prepared.state !== 'awaiting_review') deny('GOVERNED_BROWSER_NOT_AWAITING_REVIEW');
    const run = await browser.execute({ actor: 'browser-operator', tenant: 'local' }, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
    if (run.state !== 'completed') deny('GOVERNED_BROWSER_RUN_FAILED:' + String(run.error));
    if (!isGovernedBrowserReceipt(run.result)) deny('GOVERNED_BROWSER_RECEIPT_MALFORMED');
    if (run.result.observation.title !== 'Governed') deny('GOVERNED_BROWSER_TITLE_MISMATCH');
    if (!run.result.observation.text.includes('Hello')) deny('GOVERNED_BROWSER_TEXT_MISSING');
    return { title: run.result.observation.title, links: run.result.observation.links, scripts: run.result.observation.scripts };
  }));

  // 3. The page's own program never ran.
  stages.push(await stage('the-page-cannot-run-a-program', async () => {
    const browser = makeBrowser();
    const prepared = browser.prepare({ actor: 'browser-operator', tenant: 'local' }, { eventId: 'event-2', originId: 'fixture', path: '/page', html: DOCUMENT });
    const run = await browser.execute({ actor: 'browser-operator', tenant: 'local' }, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
    if (run.state !== 'completed') deny('GOVERNED_BROWSER_RUN_FAILED:' + String(run.error));
    if (run.result.observation.marker !== 'undefined') deny('GOVERNED_BROWSER_SCRIPT_EXECUTED');
    if (run.result.scriptsExecuted !== false) deny('GOVERNED_BROWSER_SCRIPT_CLAIM_FALSE');
    return { marker: run.result.observation.marker, scriptElements: run.result.observation.scripts };
  }));

  // 4. The kernel applied the limits that were declared, and the process is
  //    in a namespace the host is not in.
  stages.push(await stage('the-kernel-applied-the-declared-limits', async () => {
    const sandbox = browserSandbox();
    const browser = makeBrowser({ sandbox });
    const prepared = browser.prepare({ actor: 'browser-operator', tenant: 'local' }, { eventId: 'event-3', originId: 'fixture', path: '/page', html: DOCUMENT });
    const run = await browser.execute({ actor: 'browser-operator', tenant: 'local' }, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE ' + prepared.reviewHash });
    if (run.state !== 'completed') deny('GOVERNED_BROWSER_RUN_FAILED:' + String(run.error));
    const kernel = run.result.kernel;
    if (!kernel || kernel.pid === null) deny('GOVERNED_BROWSER_PROCESS_NOT_FOUND');
    const limits = kernel.limits;
    if (!limits || !limits.data) deny('GOVERNED_BROWSER_KERNEL_LIMITS_MISSING');
    if (limits.data.soft !== '1073741824') deny('GOVERNED_BROWSER_KERNEL_DATA_LIMIT_NOT_APPLIED');
    if (limits.openFiles.soft !== '512') deny('GOVERNED_BROWSER_KERNEL_FILE_LIMIT_NOT_APPLIED');
    const hostNet = readProcessNamespace(process.pid, 'net');
    const hostPid = readProcessNamespace(process.pid, 'pid');
    if (kernel.namespaces.net === hostNet) deny('GOVERNED_BROWSER_NET_NAMESPACE_NOT_ENTERED');
    if (kernel.namespaces.pid === hostPid) deny('GOVERNED_BROWSER_PID_NAMESPACE_NOT_ENTERED');
    return { pid: kernel.pid, dataLimit: limits.data.soft, openFiles: limits.openFiles.soft, cpu: limits.cpu.soft, netNamespace: kernel.namespaces.net, hostNetNamespace: hostNet };
  }));

  // 5. The browser has no network, and the host's loopback is not its
  //    loopback.
  stages.push(await stage('the-governed-browser-has-no-network', async () => {
    const server = http.createServer((request, response) => response.end('host-secret'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const sandbox = browserSandbox();
      const launch = sandbox.launcher('/usr/bin/python3', ['-c', `import socket\ntry:\n    s=socket.create_connection(("127.0.0.1",${port}),2)\n    print("connected:"+s.recv(64).decode())\nexcept OSError as e:\n    print("refused:"+str(e.errno))`]);
      const inside = spawnSync(launch.program, launch.args, { encoding: 'utf8', timeout: 30000 });
      const out = (inside.stdout || '').trim();
      if (out.startsWith('connected:')) deny('GOVERNED_BROWSER_NETWORK_NOT_ISOLATED');
      if (!out.startsWith('refused:')) deny('GOVERNED_BROWSER_NETWORK_PROBE_INCONCLUSIVE');
      const outside = await new Promise(resolve => {
        const request = http.get({ host: '127.0.0.1', port, path: '/' }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        request.on('error', () => resolve(null));
      });
      if (outside !== 'host-secret') deny('GOVERNED_BROWSER_NETWORK_FIXTURE_BROKEN');
      return { hostPort: port, inside: out, hostReached: true };
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }));

  // 6. The confinement is committed to the review hash, so a reviewer
  //    approves the boundary and not only the work.
  stages.push(await stage('the-review-hash-commits-to-the-confinement', async () => {
    const tight = makeBrowser({ sandbox: browserSandbox({ openFiles: 64 }) });
    const loose = makeBrowser({ sandbox: browserSandbox({ openFiles: 512 }) });
    const caller = { actor: 'browser-operator', tenant: 'local' };
    const one = tight.prepare(caller, { eventId: 'event-a', originId: 'fixture', path: '/page', html: DOCUMENT });
    const two = loose.prepare(caller, { eventId: 'event-b', originId: 'fixture', path: '/page', html: DOCUMENT });
    if (one.reviewHash === two.reviewHash) deny('GOVERNED_BROWSER_CONFINEMENT_NOT_COMMITTED');
    if (one.manifest.confinement.limits.openFiles !== 64) deny('GOVERNED_BROWSER_CONFINEMENT_NOT_DECLARED');
    return { tight: one.reviewHash, loose: two.reviewHash };
  }));

  // 7. The refusals: a locked browser, a wrong approval, a path that was
  //    not declared, an unknown origin, a document that is too large, and a
  //    caller from another scope.
  stages.push(await stage('the-governed-browser-refuses-what-it-must', async () => {
    const refused = [];
    const attempt = async fn => { try { await fn(); } catch (error) { refused.push(error.message); } };
    await attempt(() => createGovernedBrowser({ mode: 'locked' }));
    const browser = makeBrowser();
    const caller = { actor: 'browser-operator', tenant: 'local' };
    await attempt(() => browser.prepare(caller, { eventId: 'x', originId: 'unknown', path: '/page', html: DOCUMENT }));
    await attempt(() => browser.prepare(caller, { eventId: 'x', originId: 'fixture', path: '/other', html: DOCUMENT }));
    await attempt(() => browser.prepare(caller, { eventId: 'x', originId: 'fixture', path: '/page', html: '' }));
    await attempt(() => browser.prepare(caller, { eventId: 'x', originId: 'fixture', path: '/page', html: 'a'.repeat(GOVERNED_BROWSER_MAX_BYTES + 1) }));
    await attempt(() => browser.prepare({ actor: 'someone-else', tenant: 'local' }, { eventId: 'x', originId: 'fixture', path: '/page', html: DOCUMENT }));
    const prepared = browser.prepare(caller, { eventId: 'event-6', originId: 'fixture', path: '/page', html: DOCUMENT });
    await attempt(() => browser.execute(caller, { id: prepared.id, reviewHash: '0'.repeat(64), confirmation: 'APPROVE ' + '0'.repeat(64) }));
    await attempt(() => browser.execute(caller, { id: prepared.id, reviewHash: prepared.reviewHash, confirmation: 'APPROVE wrong' }));
    if (!refused.includes('GOVERNED_BROWSER_LOCKED')) deny('GOVERNED_BROWSER_LOCKED_NOT_REFUSED');
    if (!refused.includes('GOVERNED_BROWSER_ORIGIN_DENIED')) deny('GOVERNED_BROWSER_ORIGIN_NOT_REFUSED');
    if (!refused.includes('GOVERNED_BROWSER_PATH_DENIED')) deny('GOVERNED_BROWSER_PATH_NOT_REFUSED');
    if (!refused.includes('GOVERNED_BROWSER_DOCUMENT_LIMIT')) deny('GOVERNED_BROWSER_DOCUMENT_LIMIT_NOT_REFUSED');
    if (!refused.includes('GOVERNED_BROWSER_SCOPE_DENIED')) deny('GOVERNED_BROWSER_SCOPE_NOT_REFUSED');
    if (!refused.includes('GOVERNED_BROWSER_APPROVAL_REQUIRED')) deny('GOVERNED_BROWSER_APPROVAL_NOT_REFUSED');
    return { refusals: [...new Set(refused)].sort() };
  }));

  // 8. The same event asked for twice is the same event, and the key is
  //    derived rather than supplied.
  stages.push(await stage('the-render-key-is-derived-and-replays', async () => {
    const browser = makeBrowser();
    const caller = { actor: 'browser-operator', tenant: 'local' };
    const first = browser.prepare(caller, { eventId: 'event-7', originId: 'fixture', path: '/page', html: DOCUMENT });
    const second = browser.prepare(caller, { eventId: 'event-7', originId: 'fixture', path: '/page', html: DOCUMENT });
    if (first.id !== second.id) deny('GOVERNED_BROWSER_REPLAY_NOT_IDEMPOTENT');
    if (first.manifest.idempotencyKey !== deriveBrowserKey({ scope: { actor: 'browser-operator', tenant: 'local' }, originId: 'fixture', path: '/page', documentHash: first.manifest.documentHash })) deny('GOVERNED_BROWSER_KEY_NOT_DERIVED');
    const other = browser.prepare(caller, { eventId: 'event-8', originId: 'fixture', path: '/page', html: DOCUMENT + '<!--other-->' });
    if (other.manifest.idempotencyKey === first.manifest.idempotencyKey) deny('GOVERNED_BROWSER_KEY_COLLISION');
    return { key: first.manifest.idempotencyKey, secondKey: other.manifest.idempotencyKey };
  }));

  // 9. What was and was not exercised.
  stages.push(await stage('the-report-names-what-was-and-was-not-exercised', () => ({
    kernelConfinementExercised: true,
    filesystemConfinementExercised: false,
    networkExercised: false,
    hostedVerified: false,
    modelCalls: 0,
    publicOriginContacted: false
  })));

  const failed = stages.filter(entry => entry.state !== 'passed');
  return {
    schema: GOVERNED_BROWSER_ACCEPTANCE_SCHEMA,
    passed: failed.length === 0,
    skipped: false,
    reason: null,
    stages,
    evidence: {
      browserSchema: GOVERNED_BROWSER_SCHEMA,
      receiptSchema: GOVERNED_BROWSER_RECEIPT_SCHEMA,
      kernelConfinementExercised: true,
      filesystemConfinementExercised: false,
      networkExercised: false,
      hostedVerified: false,
      modelCalls: 0
    }
  };
}

// The operator-facing entry point.
export async function acceptGovernedBrowserEndToEnd({ keep = false } = {}) {
  const acceptance = await runGovernedBrowserAcceptance({});
  return {
    schema: 'eternyx-governed-browser-acceptance-report-v1',
    state: acceptance.skipped ? 'skipped' : (acceptance.passed ? 'passed' : 'failed'),
    reason: acceptance.reason,
    acceptance,
    kernelConfinementExercised: acceptance.evidence.kernelConfinementExercised,
    networkExercised: false
  };
}
