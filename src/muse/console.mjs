import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

// The operator console: a local web surface over the threads.
//
// A Muse-class agent that runs without a person watching it is a black box.
// The console is the product surface that makes a run legible: the thread list,
// a plan card, the progress of the run, the approval that is waiting, the
// outcome and the evidence behind it.
//
// The rules this surface keeps, in the same spirit as the rest of the
// repository's local servers:
//
//   * It binds to loopback only and refuses any other bind address.
//   * The `Host` header must be exactly `127.0.0.1:<port>`, so a name that
//     resolves to the machine cannot borrow the page.
//   * A request with an `Origin` header is refused: the console is not a
//     cross-origin API and never sets `Access-Control-Allow-Origin`.
//   * Forwarding headers are refused, so a proxy cannot make it look
//     local.
//   * A state change needs the per-process console token, which the operator
//     page carries. A page on another origin cannot read it, so it cannot
//     forge an approval.
//   * Every value that reaches the page is escaped. A goal, a plan title or a
//     tool output is data, never markup.
//
// The console exposes no signing key, no credential and no model
// configuration. It reads the same scope-bound store the library reads and
// calls the same orchestrator methods, so it cannot do anything the library
// does not already allow.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);
const MAX_BODY = 65536;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function json(value) {
  return JSON.stringify(value);
}

// The approval a thread is waiting for, if any: the last request for an
// approval with no decision after it.
function pendingApproval(turns) {
  const request = [...turns].reverse().find(turn => turn.kind === 'notice' && turn.body?.reason === 'APPROVAL_REQUIRED');
  if (!request) return null;
  const decided = turns.some(turn => turn.seq > request.seq && turn.kind === 'notice'
    && (turn.body?.reason === 'APPROVAL_GRANTED' || turn.body?.reason === 'APPROVAL_DENIED'));
  if (decided) return null;
  return Object.freeze({
    approvalId: request.body.approvalId,
    stepId: request.body.stepId,
    question: request.body.question,
    risk: request.body.risk
  });
}

function threadView(store, scope, thread) {
  const turns = store.turns(scope, thread.threadId);
  const chain = store.verify(scope, thread.threadId);
  return Object.freeze({
    thread,
    turns,
    chain: Object.freeze({ ok: chain.ok, turns: chain.turns, head: chain.head ?? null }),
    approval: pendingApproval(turns)
  });
}

const STYLE = "body{font:14px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e8ee}" +
  "h1{font-size:18px;margin:0 0 16px}h2{font-size:15px;margin:24px 0 8px}" +
  "table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:6px 10px;border-bottom:1px solid #232733;vertical-align:top}" +
  "code{font-family:ui-monospace,monospace;font-size:12px;color:#9fb4d8}" +
  ".badge{display:inline-block;padding:1px 8px;border-radius:10px;background:#1b2030;font-size:12px}" +
  ".done{background:#12351f}.failed{background:#3a1414}.waiting{background:#3a2f12}.open,.running{background:#12283a}" +
  "form{display:inline}input{font-family:ui-monospace,monospace;padding:4px 6px;background:#0b0d12;color:#e6e8ee;border:1px solid #2a2f3d}" +
  "button{padding:4px 10px;border-radius:6px;border:1px solid #2a2f3d;background:#1b2030;color:#e6e8ee;cursor:pointer}" +
  ".muted{color:#8b93a7}";

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>` +
    `<body>${body}</body></html>`;
}

function statusBadge(status) {
  return `<span class="badge ${escapeHtml(status)}">${escapeHtml(status)}</span>`;
}

function indexPage(threads, scope) {
  const rows = threads.map(thread =>
    `<tr><td>${statusBadge(thread.status)}</td><td><a href="/threads/${encodeURIComponent(thread.threadId)}">${escapeHtml(thread.threadId)}</a></td>` +
    `<td>${escapeHtml(thread.title)}</td><td class="muted">${escapeHtml(thread.objective)}</td><td class="muted">${escapeHtml(new Date(thread.updatedAt).toISOString())}</td></tr>`).join('');
  const body = `<h1>Muse threads</h1><p class="muted">scope ${escapeHtml(scope.actor)} / ${escapeHtml(scope.tenant)} &middot; ${threads.length} thread(s)</p>` +
    `<table><thead><tr><th>status</th><th>thread</th><th>title</th><th>objective</th><th>updated</th></tr></thead><tbody>${rows}</tbody></table>`;
  return page('Muse threads', body);
}

function turnRow(turn) {
  const body = escapeHtml(json(turn.body));
  return `<tr><td>${turn.seq}</td><td>${escapeHtml(turn.role)}</td><td>${escapeHtml(turn.kind)}</td><td><code>${body}</code></td></tr>`;
}

function threadPage(view, token) {
  const thread = view.thread;
  const approval = view.approval;
  const approve = approval
    ? `<form method="post" action="/api/threads/${encodeURIComponent(thread.threadId)}/approve">` +
      `<input name="approvalId" value="${escapeHtml(approval.approvalId)}">` +
      `<input name="confirmation" value="APPROVE ${escapeHtml(approval.approvalId)}">` +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      `<button type="submit">approve</button></form>` +
      `<form method="post" action="/api/threads/${encodeURIComponent(thread.threadId)}/deny">` +
      `<input name="approvalId" value="${escapeHtml(approval.approvalId)}">` +
      `<input name="confirmation" value="DENY ${escapeHtml(approval.approvalId)}">` +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      `<button type="submit">deny</button></form>`
    : `<p class="muted">no approval is waiting.</p>`;
  const chain = view.chain.ok
    ? `<p class="muted">hash chain verified over ${view.chain.turns} turn(s); head <code>${escapeHtml(view.chain.head ?? '')}</code></p>`
    : `<p class="failed">hash chain NOT verified</p>`;
  const rows = view.turns.map(turnRow).join('');
  const body = `<h1>${escapeHtml(thread.title)}</h1>` +
    `<p>${statusBadge(thread.status)} <code>${escapeHtml(thread.threadId)}</code></p>` +
    `<p class="muted">${escapeHtml(thread.objective)}</p>` +
    `<h2>Plan and progress</h2>` +
    `<table><thead><tr><th>#</th><th>role</th><th>kind</th><th>body</th></tr></thead><tbody>${rows}</tbody></table>` +
    `<h2>Approval</h2>${approve}` +
    `<h2>Evidence</h2>${chain}`;
  // The page polls so a run in progress is visible without a refresh key, and
  // it may post a decision back to this origin and no other.
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'">` +
    `<title>${escapeHtml(thread.title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

// Start the console. It binds to loopback and refuses anything else.
export async function openMuseConsole({ store, muse, scope, clock = Date.now, host = '127.0.0.1' } = {}) {
  if (store === null || typeof store !== 'object') deny('INVALID_MUSE_CONSOLE');
  for (const name of ['thread', 'threads', 'turns', 'verify']) {
    if (typeof store[name] !== 'function') deny('INVALID_MUSE_CONSOLE');
  }
  if (muse === null || typeof muse !== 'object') deny('INVALID_MUSE_CONSOLE');
  for (const name of ['status', 'run', 'resume', 'reject']) {
    if (typeof muse[name] !== 'function') deny('INVALID_MUSE_CONSOLE');
  }
  if (!scopeOK(scope) || typeof clock !== 'function') deny('INVALID_MUSE_CONSOLE');
  if (!LOOPBACK.has(host)) deny('INVALID_MUSE_CONSOLE');

  const token = randomBytes(24).toString('hex');

  const server = createServer({ requestTimeout: 5000, headersTimeout: 3000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (status, type, body) => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };
    const sendJson = (status, value) => send(status, 'application/json; charset=utf-8', json(value));

    const address = server.address();
    const expectedHost = host === '::1' ? `[::1]:${address.port}` : `${host}:${address.port}`;
    if (req.headers.host !== expectedHost) return send(403, 'text/plain; charset=utf-8', 'Denied');
    if (req.headers.origin !== undefined) return send(403, 'text/plain; charset=utf-8', 'Denied');
    if (Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'))) return send(403, 'text/plain; charset=utf-8', 'Denied');

    const url = new URL(req.url, `http://${expectedHost}`);
    const path = url.pathname;

    if (req.method === 'GET') {
      if (path === '/') {
        const threads = store.threads(scope);
        if (url.searchParams.get('format') === 'json') return sendJson(200, { scope, threads });
        return send(200, 'text/html; charset=utf-8', indexPage(threads, scope));
      }
      if (path.startsWith('/threads/')) {
        const threadId = decodeURIComponent(path.slice('/threads/'.length));
        const thread = store.thread(scope, threadId);
        if (!thread) return send(404, 'text/plain; charset=utf-8', 'Not found');
        const view = threadView(store, scope, thread);
        return send(200, 'text/html; charset=utf-8', threadPage(view, token));
      }
      if (path.startsWith('/api/threads/')) {
        const threadId = decodeURIComponent(path.slice('/api/threads/'.length));
        const thread = store.thread(scope, threadId);
        if (!thread) return sendJson(404, { error: 'THREAD_NOT_FOUND' });
        return sendJson(200, threadView(store, scope, thread));
      }
      return send(404, 'text/plain; charset=utf-8', 'Not found');
    }

    if (req.method !== 'POST') return send(405, 'text/plain; charset=utf-8', 'Method denied');

    const type = req.headers['content-type'];
    if (typeof type !== 'string') return sendJson(415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
    if (!type.startsWith('application/json') && !type.startsWith('application/x-www-form-urlencoded')) {
      return sendJson(415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { aborted = true; return; }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (aborted) return sendJson(413, { error: 'BODY_TOO_LARGE' });
      const raw = Buffer.concat(chunks).toString('utf8');

      let body;
      let presented;
      if (type.startsWith('application/json')) {
        try { body = JSON.parse(raw); }
        catch { return sendJson(400, { error: 'INVALID_JSON' }); }
        presented = req.headers['x-console-token'];
      } else {
        const form = new URLSearchParams(raw);
        body = Object.fromEntries(form.entries());
        presented = form.get('token');
      }
      if (!record(body)) return sendJson(400, { error: 'INVALID_BODY' });

      // A state change needs the console token. It is minted per process and
      // only the operator page carries it, so a page on another origin cannot
      // forge an approval.
      if (typeof presented !== 'string' || presented.length !== token.length || !presented.split('').every((c, i) => c === token[i])) {
        return sendJson(403, { error: 'CONSOLE_TOKEN_REQUIRED' });
      }
      delete body.token;

      const match = /^\/api\/threads\/([^/]+)\/(approve|deny|run)$/.exec(path);
      if (!match) return sendJson(404, { error: 'NOT_FOUND' });
      const threadId = decodeURIComponent(match[1]);
      const action = match[2];
      if (!store.thread(scope, threadId)) return sendJson(404, { error: 'THREAD_NOT_FOUND' });

      try {
        if (action === 'run') {
          const result = await muse.run(scope, threadId);
          return sendJson(200, result);
        }
        if (!exact(body, ['approvalId', 'confirmation'])) return sendJson(400, { error: 'INVALID_BODY' });
        const result = action === 'approve'
          ? await muse.resume(scope, threadId, { approvalId: body.approvalId, confirmation: body.confirmation })
          : await muse.reject(scope, threadId, { approvalId: body.approvalId, confirmation: body.confirmation });
        return sendJson(200, result);
      } catch (e) {
        const code = String(e?.message ?? 'CONSOLE_ACTION_FAILED');
        if (code === 'THREAD_NOT_FOUND') return sendJson(404, { error: code });
        if (code === 'THREAD_NOT_WAITING' || code === 'THREAD_STATE_CONFLICT') return sendJson(409, { error: code });
        return sendJson(400, { error: code });
      }
    });
    req.on('error', () => sendJson(400, { error: 'INVALID_REQUEST' }));
  });

  server.maxConnections = 8;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  return Object.freeze({
    host,
    port: address.port,
    url: `http://${host}:${address.port}/`,
    token,
    close: () => new Promise(resolve => server.close(() => resolve()))
  });
}
