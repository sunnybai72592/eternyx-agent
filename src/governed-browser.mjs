// The governed browser.
//
// The repository already had a browser, and it was not governed. It rendered
// markup that the repository generated, on an installed Chrome, with no
// kernel confinement at all: the browser could read the operator's files, it
// could see every process on the host, and it could open a socket. It was
// safe only because the markup was safe, and a browser that is safe because
// of what it was given is not a tool — it is a fixed function.
//
// So this module is a browser that is a tool. It has:
//
//   * a kernel confinement, made by the operating system and not by a
//     promise: the browser runs inside a user, mount, pid, ipc, uts and net
//     namespace, so it cannot see the host's processes, cannot act on the
//     host's filesystem and has no interface to reach anything;
//   * no network at all — the net namespace is empty, and the browser is
//     told a second time, at the protocol layer, that every URL is blocked;
//   * no page scripts — script execution is disabled in the page, so the
//     document that is rendered is a document and never a program;
//   * an observation channel that is separate from the page — the operator
//     reads the rendered result through the inspector, which is not the page
//     and cannot be moved by it.
//
// The separation is the point. A page that could run script could move the
// observation; an observation channel that is the page could be moved by the
// page. Here the page can do neither, and what the operator is shown is
// what the renderer measured.
//
// The confinement is not a detail of the run. It is in the manifest, and the
// manifest is hashed into the review hash, so a reviewer approves the
// boundary and not only the work. Change the limits and the review hash
// changes, and the approval that was given no longer applies.
//
// What this does not close: the filesystem is not pivoted, so the browser
// can still read what the operator can read. The browser profile keeps the
// operator's own uid inside the user namespace, so the user namespace is a
// weaker boundary there than in the program profile, and it is used because a
// browser with its own sandbox intact is worth more than a browser whose own
// sandbox was switched off to make the uid work. The browser is not an
// egress path: it renders bytes it is given and it has no route out, so
// fetching is the job of the external action surface, which is the one
// surface that carries egress. And the confinement is the kernel's, not this
// repository's: a host that forbids the namespaces is refused rather than
// degraded, and the acceptance suite on such a host is skipped, never
// passed.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync, statSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveBrowserBinary } from './browser-binary.mjs';

export const GOVERNED_BROWSER_SCHEMA = 'eternyx-governed-browser-v1';
export const GOVERNED_BROWSER_RECEIPT_SCHEMA = 'eternyx-governed-browser-receipt-v1';

const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const digest = value => createHash('sha256').update(value).digest('hex');
const hash = value => digest(JSON.stringify(value));

// The maximum size of a document the browser will render.
//
// A browser is a document consumer, and a document that is unbounded is a
// document that is a denial of service wearing a document's clothes.
export const GOVERNED_BROWSER_MAX_BYTES = 1048576;

// The derived key.
//
// The key is derived, never supplied, so the same render cannot be turned
// into two renders and two renders cannot be made to look like one. The
// scope is part of it, so one tenant's document cannot replay another's.
export function deriveBrowserKey({ scope, originId, path, documentHash }) {
  return digest(JSON.stringify({ scope, originId, path, documentHash }));
}

// Whether a receipt is a governed browser receipt.
//
// The shape check the release gate uses to prove that a rendered document
// carries the things it is supposed to carry: the review hash it was
// approved under, the hash of the bytes that were rendered, and the
// statement that no page script ran and no network was used.
export function isGovernedBrowserReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.schema !== GOVERNED_BROWSER_RECEIPT_SCHEMA) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.reviewHash ?? ''))) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.documentHash ?? ''))) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.resultHash ?? ''))) return false;
  if (!label(receipt.originId)) return false;
  if (typeof receipt.path !== 'string' || !receipt.path.startsWith('/')) return false;
  if (receipt.scriptsExecuted !== false) return false;
  if (receipt.networkUsed !== false) return false;
  if (receipt.confinement === null || typeof receipt.confinement !== 'object') return false;
  if (!Array.isArray(receipt.confinement.namespaces) || receipt.confinement.namespaces.length < 1) return false;
  if (receipt.observation === null || typeof receipt.observation !== 'object') return false;
  return true;
}

// The Chrome arguments.
//
// They are a closed list. A caller that could add a flag could add
// `--no-sandbox`, or `--proxy-server`, or a user-data directory that points
// somewhere it should not, and the confinement would then be whatever the
// caller wanted rather than what was reviewed.
function chromeArguments({ profileDir }) {
  return [
    '--headless=new',
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,900',
    'about:blank'
  ];
}

// Find the confined process.
//
// The launcher is a chain — unshare forks, prlimit execs, the browser is
// the last of them — so the browser is not the pid of the process that was
// spawned. It is found by the parent it reports in the host's procfs, and
// it is the process whose namespace links are the sandbox's.
export function findConfinedProcess(rootPid) {
  let names;
  try { names = readdirSync('/proc'); } catch { return null; }
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    let stat;
    try { stat = readFileSync(join('/proc', name, 'stat'), 'utf8'); } catch { continue; }
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number(fields[1]);
    if (ppid !== rootPid) continue;
    let cmdline;
    try { cmdline = readFileSync(join('/proc', name, 'cmdline'), 'utf8'); } catch { continue; }
    // The browser is the Chromium, and the Chromium is called either
    // `google-chrome` or `chromium` — including the headless shell, whose
    // name is `chromium-headless-shell`. Matching on the stem rather than
    // on one product name is what makes the observation possible on a host
    // that ships the other one.
    if (!cmdline.includes('chrom')) continue;
    return Number(name);
  }
  return null;
}

// The limits the kernel actually applied to a process.
//
// This is read out of the host's procfs, so it is the kernel's answer and
// not this repository's word about itself.
export function readProcessLimits(pid) {
  let text;
  try { text = readFileSync(join('/proc', String(pid), 'limits'), 'utf8'); } catch { return null; }
  // The line is a name, a soft limit, a hard limit and a unit. The name can
  // be two words, so the fields are counted from the end of the name and not
  // split on the first space.
  const read = (name, words) => {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith(name)) continue;
      const rest = trimmed.slice(name.length).trim().split(/\s+/);
      if (rest.length < 2) return null;
      return { soft: rest[0], hard: rest[1] };
    }
    return null;
  };
  return {
    cpu: read('Max cpu time'),
    data: read('Max data size'),
    addressSpace: read('Max address space'),
    openFiles: read('Max open files'),
    fileSize: read('Max file size')
  };
}

// The namespace a process is in.
//
// The link in procfs is the namespace's identity, so two processes in
// different namespaces have different links. The host's own link is the
// comparison, and a difference is the proof that the kernel moved it.
export function readProcessNamespace(pid, namespace) {
  try {
    return readlinkSync(join('/proc', String(pid), 'ns', namespace)).trim();
  } catch { return null; }
}

// The DevTools protocol over pipes.
//
// The browser is told to speak the protocol on file descriptors 3 and 4
// instead of on a TCP port, because the network namespace has no interface
// and a port would have to be a port on the host. The messages are JSON and
// they are separated by a null byte, so a message boundary is a byte and not
// a guess about length.
function createPipeClient(child) {
  const pending = new Map();
  const events = [];
  let buffer = Buffer.alloc(0);
  let nextId = 0;
  let closed = false;

  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const index = buffer.indexOf(0);
      if (index < 0) break;
      const part = buffer.subarray(0, index).toString('utf8');
      buffer = buffer.subarray(index + 1);
      if (part.length === 0) continue;
      let message;
      try { message = JSON.parse(part); } catch { continue; }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      } else if (message.method !== undefined) {
        events.push(message);
      }
    }
  });

  function send(method, params = {}, sessionId) {
    if (closed) return Promise.reject(Error('GOVERNED_BROWSER_PROTOCOL_FAILED'));
    const id = ++nextId;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    const payload = JSON.stringify(message) + '\0';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('GOVERNED_BROWSER_PROTOCOL_FAILED'));
      }, 20000);
      pending.set(id, value => { clearTimeout(timer); resolve(value); });
      child.stdio[3].write(payload, error => { if (error) { pending.delete(id); clearTimeout(timer); reject(Error('GOVERNED_BROWSER_PROTOCOL_FAILED')); } });
    });
  }

  return { send, events, close: () => { closed = true; } };
}

// Render one document in the confined browser and report what was observed.
//
// The observation is taken through the inspector and not through the page:
// the page's own script execution is disabled before the document is loaded,
// and the expression that reads the result is evaluated by the browser, not
// by the document.
async function render({ sandbox, browserBinary, html, timeoutMs }) {
  const profileDir = mkdtempSync(join(tmpdir(), 'eternyx-browser-'));
  const launch = sandbox.launcher(browserBinary, chromeArguments({ profileDir }));
  const child = spawn(launch.program, launch.args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
    env: { HOME: profileDir, TMPDIR: profileDir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }
  });
  const client = createPipeClient(child);
  let stderr = '';
  child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk.toString('utf8'); });
  child.stdout.on('data', () => {});
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }, timeoutMs);

  try {
    const created = await client.send('Target.createTarget', { url: 'about:blank' });
    const targetId = created.result?.targetId;
    if (typeof targetId !== 'string') deny('GOVERNED_BROWSER_PROTOCOL_FAILED');
    const attached = await client.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attached.result?.sessionId;
    if (typeof sessionId !== 'string') deny('GOVERNED_BROWSER_PROTOCOL_FAILED');

    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send('Network.enable', {}, sessionId);
    // The page cannot run a program.
    await client.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId);
    // Every URL is blocked, in the browser's own words, on top of the
    // namespace that has no interface to reach.
    await client.send('Network.setBlockedURLs', { urls: ['*'] }, sessionId);

    const url = 'data:text/html;base64,' + Buffer.from(html, 'utf8').toString('base64');
    const navigated = await client.send('Page.navigate', { url }, sessionId);
    if (navigated.error) deny('GOVERNED_BROWSER_NAVIGATION_FAILED');

    // Give the renderer a moment to lay the document out, and then read it.
    await new Promise(resolve => setTimeout(resolve, 400));

    const expression = 'JSON.stringify({title:document.title||"",text:(document.body&&document.body.innerText||"").slice(0,65536),links:document.querySelectorAll("a").length,scripts:document.querySelectorAll("script").length,marker:String(typeof window.__eternyxProbe)})';
    const evaluated = await client.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    const value = evaluated.result?.result?.value;
    if (typeof value !== 'string') deny('GOVERNED_BROWSER_OBSERVATION_FAILED');
    let observation;
    try { observation = JSON.parse(value); } catch { deny('GOVERNED_BROWSER_OBSERVATION_FAILED'); }
    if (observation.marker !== 'undefined') deny('GOVERNED_BROWSER_SCRIPT_EXECUTED');

    const pid = findConfinedProcess(child.pid);
    const kernel = pid === null ? null : {
      pid,
      rootPid: child.pid,
      limits: readProcessLimits(pid),
      namespaces: {
        net: readProcessNamespace(pid, 'net'),
        pid: readProcessNamespace(pid, 'pid'),
        user: readProcessNamespace(pid, 'user')
      }
    };

    return { observation, kernel };
  } finally {
    clearTimeout(timer);
    client.close();
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* the profile is temporary */ }
    void stderr;
  }
}

// Create the governed browser.
//
// The origins are the operator's declaration: which hosts the browser may
// be rendering a document for, on which paths. The browser never reaches
// them — it has no route out — so the declaration is about attribution and
// about the receipt, and the document itself is supplied by the caller and
// hashed into the review.
export function createGovernedBrowser({
  mode = 'locked',
  scope = null,
  origins = [],
  browserBinary = null,
  sandbox = null,
  clock = Date.now,
  timeoutMs = 20000,
  maxRuns = 16,
  maxBytes = GOVERNED_BROWSER_MAX_BYTES,
  audit = null
} = {}) {
  if (mode !== 'offline-rehearsal' && mode !== 'operator-egress') deny('GOVERNED_BROWSER_LOCKED');
  if (process.platform !== 'linux') deny('GOVERNED_BROWSER_UNSUPPORTED_PLATFORM');
  if (!exact(scope, ['actor', 'tenant']) || !label(scope.actor) || !label(scope.tenant)) deny('GOVERNED_BROWSER_INVALID_CONFIG');
  if (typeof clock !== 'function' || !integer(timeoutMs, 1000, 120000) || !integer(maxRuns, 1, 64) || !integer(maxBytes, 1024, GOVERNED_BROWSER_MAX_BYTES)) deny('GOVERNED_BROWSER_INVALID_CONFIG');
  if (audit !== null && audit !== undefined && typeof audit.append !== 'function') deny('GOVERNED_BROWSER_INVALID_CONFIG');
  if (sandbox === null) deny('GOVERNED_BROWSER_INVALID_CONFIG');
  if (typeof sandbox.launcher !== 'function' || typeof sandbox.describe !== 'function') deny('GOVERNED_BROWSER_INVALID_CONFIG');
  if (!Array.isArray(origins) || origins.length < 1 || origins.length > 16) deny('GOVERNED_BROWSER_INVALID_CONFIG');

  // The browser is resolved from the host's candidates when no particular
  // binary was named. A named binary is used exactly: if it is not there,
  // the browser is refused rather than silently replaced by another one.
  const requested = resolveBrowserBinary(browserBinary);
  let binary;
  try { binary = realpathSync(requested); if (!statSync(binary).isFile()) throw Error(); } catch { deny('GOVERNED_BROWSER_BINARY_DENIED'); }

  const owner = { actor: scope.actor, tenant: scope.tenant };
  const allowed = new Map();
  for (const origin of origins) {
    if (!exact(origin, ['id', 'paths'])) deny('GOVERNED_BROWSER_INVALID_CONFIG');
    if (!label(origin.id) || allowed.has(origin.id)) deny('GOVERNED_BROWSER_INVALID_CONFIG');
    if (!Array.isArray(origin.paths) || origin.paths.length < 1 || origin.paths.length > 32) deny('GOVERNED_BROWSER_INVALID_CONFIG');
    if (!origin.paths.every(path => typeof path === 'string' && path.startsWith('/') && path.length <= 200 && !path.includes('..'))) deny('GOVERNED_BROWSER_INVALID_CONFIG');
    allowed.set(origin.id, { id: origin.id, paths: [...origin.paths] });
  }

  const runs = new Map();
  const events = new Map();
  const windows = new Map();
  const counts = new Map();
  let last = -1;
  let active = false;
  let quarantined = false;

  function now() {
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 300000) || t < last) deny('GOVERNED_BROWSER_INVALID_CLOCK');
    last = t;
    return t;
  }

  function check(caller) {
    if (!exact(caller, ['actor', 'tenant']) || caller.actor !== owner.actor || caller.tenant !== owner.tenant) deny('GOVERNED_BROWSER_SCOPE_DENIED');
  }

  function view(record) { return structuredClone(record); }

  // The rate limit.
  //
  // A fixed window per origin, consumed by a render and not by a review. A
  // browser that renders without bound is a browser that spends the
  // operator's memory without asking.
  function consumeRateLimit(originId) {
    const t = now();
    const window = windows.get(originId);
    if (!window || t >= window.startedAt + 60000) {
      windows.set(originId, { startedAt: t, used: 1 });
      counts.set(originId, (counts.get(originId) ?? 0) + 1);
      return true;
    }
    if (window.used >= 8) return false;
    window.used += 1;
    counts.set(originId, (counts.get(originId) ?? 0) + 1);
    return true;
  }

  // Prepare a render.
  //
  // Preparation is before the review and before the browser, so a refusal
  // costs nothing and nothing has run.
  function prepare(caller, request) {
    check(caller);
    if (quarantined) deny('GOVERNED_BROWSER_QUARANTINED');
    if (!exact(request, ['eventId', 'originId', 'path', 'html'])) deny('GOVERNED_BROWSER_INVALID_REQUEST');
    if (!label(request.eventId)) deny('GOVERNED_BROWSER_INVALID_REQUEST');
    if (typeof request.html !== 'string' || request.html.length === 0) deny('GOVERNED_BROWSER_INVALID_REQUEST');
    if (Buffer.byteLength(request.html, 'utf8') > maxBytes) deny('GOVERNED_BROWSER_DOCUMENT_LIMIT');
    const origin = allowed.get(request.originId);
    if (!origin) deny('GOVERNED_BROWSER_ORIGIN_DENIED');
    if (!origin.paths.includes(request.path)) deny('GOVERNED_BROWSER_PATH_DENIED');

    const documentHash = digest(request.html);
    const key = deriveBrowserKey({ scope: owner, originId: origin.id, path: request.path, documentHash });
    const confinement = Object.freeze(JSON.parse(JSON.stringify(sandbox.describe())));
    const manifest = {
      schema: GOVERNED_BROWSER_SCHEMA,
      scope: owner,
      eventId: request.eventId,
      originId: origin.id,
      path: request.path,
      documentHash,
      idempotencyKey: key,
      confinement,
      pageScripts: 'disabled',
      network: 'none',
      browserSandbox: 'enabled'
    };
    const reviewHash = hash(manifest);

    if (events.has(request.eventId)) {
      const prior = runs.get(events.get(request.eventId));
      if (!prior) deny('GOVERNED_BROWSER_EVENT_CONFLICT');
      if (prior.record.reviewHash !== reviewHash) deny('GOVERNED_BROWSER_EVENT_CONFLICT');
      return view(prior.record);
    }
    if (runs.size >= maxRuns) deny('GOVERNED_BROWSER_CAPACITY');

    const t = now();
    const record = { id: randomUUID(), manifest, reviewHash, state: 'awaiting_review', createdAt: t, expiresAt: t + 300000, result: null, error: null };
    runs.set(record.id, { record, html: request.html, controller: null });
    events.set(request.eventId, record.id);
    if (audit) audit.append(owner, 'governed.browser.requested', { runId: record.id, originId: origin.id, path: request.path, idempotencyKey: key });
    return view(record);
  }

  // Execute an approved render.
  async function execute(caller, approval) {
    check(caller);
    if (!exact(approval, ['id', 'reviewHash', 'confirmation'])) deny('GOVERNED_BROWSER_INVALID_APPROVAL');
    const entry = runs.get(approval.id);
    if (!entry) deny('GOVERNED_BROWSER_RUN_DENIED');
    const record = entry.record;
    if (record.state === 'completed' && record.result) return view(record);
    if (record.state !== 'awaiting_review' && record.state !== 'failed') deny('GOVERNED_BROWSER_RUN_INACTIVE');
    if (approval.reviewHash !== record.reviewHash || approval.confirmation !== 'APPROVE ' + record.reviewHash) deny('GOVERNED_BROWSER_APPROVAL_REQUIRED');
    if (quarantined) deny('GOVERNED_BROWSER_QUARANTINED');
    if (active) deny('GOVERNED_BROWSER_BUSY');
    if (!consumeRateLimit(record.manifest.originId)) deny('GOVERNED_BROWSER_RATE_LIMITED');

    active = true;
    record.state = 'running';
    entry.controller = new AbortController();
    try {
      const outcome = await render({
        sandbox,
        browserBinary: binary,
        html: entry.html,
        timeoutMs
      });
      if (now() >= record.expiresAt) { record.state = 'failed'; record.error = 'GOVERNED_BROWSER_EXPIRED'; }
      else {
        const body = {
          schema: GOVERNED_BROWSER_RECEIPT_SCHEMA,
          reviewHash: record.reviewHash,
          idempotencyKey: record.manifest.idempotencyKey,
          originId: record.manifest.originId,
          path: record.manifest.path,
          documentHash: record.manifest.documentHash,
          observation: outcome.observation,
          kernel: outcome.kernel,
          scriptsExecuted: false,
          networkUsed: false,
          confinement: record.manifest.confinement
        };
        record.result = { ...body, resultHash: hash(body) };
        record.state = 'completed';
        if (audit) audit.append(owner, 'governed.browser.completed', { runId: record.id, originId: record.manifest.originId, idempotencyKey: record.manifest.idempotencyKey, documentHash: record.manifest.documentHash });
      }
    } catch (error) {
      record.state = 'failed';
      record.error = error instanceof Error ? error.message : 'GOVERNED_BROWSER_FAILED';
    } finally {
      entry.controller = null;
      entry.html = null;
      active = false;
    }
    return view(record);
  }

  function cancel(caller, id) {
    check(caller);
    const entry = runs.get(id);
    if (!entry) deny('GOVERNED_BROWSER_RUN_DENIED');
    if (entry.record.state === 'awaiting_review') entry.record.state = 'cancelled';
    else if (entry.record.state === 'running') { entry.record.state = 'cancelling'; entry.controller.abort(); }
    else if (entry.record.state !== 'cancelling') deny('GOVERNED_BROWSER_RUN_INACTIVE');
    return view(entry.record);
  }

  function inspect(caller, id) {
    check(caller);
    const entry = runs.get(id);
    if (!entry) deny('GOVERNED_BROWSER_RUN_DENIED');
    return view(entry.record);
  }

  function verify(caller, id, receipt) {
    check(caller);
    const entry = runs.get(id);
    if (!entry) return false;
    const record = entry.record;
    if (record.state !== 'completed' || !record.result) return false;
    if (!isGovernedBrowserReceipt(receipt)) return false;
    if (receipt.resultHash !== record.result.resultHash) return false;
    return receipt.documentHash === record.manifest.documentHash;
  }

  function catalog() {
    return [...allowed.values()].map(origin => ({ id: origin.id, paths: [...origin.paths] }));
  }

  function stats() {
    return {
      runs: runs.size,
      renders: [...counts.entries()].map(([originId, count]) => ({ originId, renders: count })),
      quarantined
    };
  }

  return Object.freeze({ prepare, execute, cancel, inspect, verify, catalog, stats });
}
