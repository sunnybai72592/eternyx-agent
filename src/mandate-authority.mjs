import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { openMandateLedger } from './mandate-ledger.mjs';

// The mandate authority.
//
// The shared mandate ledger in `src/mandate-ledger.mjs` is the arbiter: it
// owns the slots, the fences and the reserved action keys. Its truth is one
// SQLite file, so two processes that open the same file share the contract
// but a host can only reach it if it is on the same filesystem. To ask the
// question a partition asks — what does a host do when the link to the
// arbiter is gone — the arbiter has to be reachable over a socket that can
// really be cut.
//
// This module puts the existing ledger behind one HTTP surface on its own
// TCP port. It adds no new arbitration rules: `claim`, `renew`, `release`,
// `reserveAction`, `settleAction`, `resolveAction` and `reap` are the ledger's
// own functions, and the authority refuses any operation the ledger does not
// expose. The valuable property is not the transport, it is that the same
// fence-and-duplicate semantics the local tests prove are now the semantics
// two operating system processes are held to over a real socket.
//
// What this does not close: the authority is one process on one machine, so
// "another host" is another process on loopback and not another machine. The
// socket is plaintext loopback with no TLS. The caller is authenticated by a
// signed principal and the authority authenticates its own responses with an
// HMAC over a per-request nonce and the response body, so a client with the
// key refuses an impostor that cannot sign; but the response key is symmetric
// and shared with the hosts, so a host holding it could also sign as the
// authority, and a token read off the link can still be replayed. The
// authority is not replicated, so its database is still one failure domain;
// and the clock is the authority's clock, so clock skew between hosts is not
// exercised here.
export const MANDATE_AUTHORITY_SCHEMA = 'eternyx-mandate-authority-v1';

const NONCE = /^[0-9a-f]{32,128}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const responseSignature = (key, nonce, status, payload) => createHmac('sha256', key).update(`${nonce}\n${status}\n${sha256(payload)}`).digest('hex');

const MAX_BODY = 65536;
const deny = code => { throw Error(code); };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('INVALID_JSON')); }
    });
    req.on('error', reject);
  });
}

const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

// The operations the authority forwards to the ledger. Each one is the
// ledger's own call, so the authority cannot invent an arbitration rule the
// ledger does not already enforce.
const WRITE_OPS = Object.freeze({
  registerHost: 'registerHost',
  installMandate: 'installMandate',
  claim: 'claim',
  renew: 'renew',
  release: 'release',
  reserveAction: 'reserveAction',
  settleAction: 'settleAction',
  resolveAction: 'resolveAction'
});

export function createMandateAuthority({ ledgerPath, scope, clock = Date.now, maxSlots = 16 } = {}) {
  const ledger = openMandateLedger(ledgerPath, { mode: 'local-rehearsal', scope, clock, maxSlots });

  function invoke(op, args) {
    if (typeof op !== 'string') deny('INVALID_AUTHORITY_OP');
    if (Object.hasOwn(WRITE_OPS, op)) {
      if (!plain(args)) deny('INVALID_AUTHORITY_ARGS');
      return ledger[WRITE_OPS[op]](args);
    }
    // The two retirement calls take a label, not a request object, so they
    // are forwarded by name rather than by spreading the caller's object into
    // them.
    if (op === 'retireHost') {
      if (!plain(args)) deny('INVALID_AUTHORITY_ARGS');
      return ledger.retireHost(args.hostId);
    }
    if (op === 'retireMandate') {
      if (!plain(args)) deny('INVALID_AUTHORITY_ARGS');
      return ledger.retireMandate(args.mandateId);
    }
    if (op === 'actions' || op === 'grants') {
      if (args !== undefined && !plain(args)) deny('INVALID_AUTHORITY_ARGS');
      return ledger[op](args?.mandateId);
    }
    if (op === 'mandates') return ledger.mandates();
    if (op === 'hosts') return ledger.hosts();
    if (op === 'reap') return ledger.reap();
    if (op === 'verify') return ledger.verify();
    if (op === 'events') {
      if (args !== undefined && !plain(args)) deny('INVALID_AUTHORITY_ARGS');
      return ledger.events(args?.limit ?? 200);
    }
    deny('UNKNOWN_AUTHORITY_OP');
  }

  return Object.freeze({
    schema: MANDATE_AUTHORITY_SCHEMA,
    ledger,
    invoke,
    verify: () => ledger.verify(),
    events: limit => ledger.events(limit),
    close: () => ledger.close()
  });
}

// The HTTP surface over the authority, so a host can reach it over a socket
// that a proxy can sever. It speaks one JSON body per request and maps the
// ledger's refusal codes back to the host unchanged, so a client sees the
// same `FENCE_STALE`, `GRANT_DENIED`, `DUPLICATE_ACTION` and
// `MANDATE_SLOTS_EXHAUSTED` it would see against a local file.
//
// Identity. Every call carries a signed principal in `Authorization: Bearer`.
// The principal authority (`src/principal.mjs`) is injected by the operator,
// so the authority holds only the verification side of the HMAC key and can
// verify a token it never issued. The host id is the principal's subject, a
// host-scoped operation may only act as its own subject, and the caller must
// hold `mission.execute` and belong to the authority's tenant. A caller with
// no token, a forged token, an expired token, the wrong tenant or a role
// without the capability is refused by the authority before the ledger is
// ever consulted.
//
// Responses. When the operator supplies `responseKey`, every response is
// signed: the caller sends a fresh nonce in `X-Authority-Nonce` and the
// authority returns `X-Authority-Signature`, an HMAC-SHA256 over the nonce,
// the HTTP status and the SHA-256 of the exact response body. A client that
// holds the key therefore refuses a server that cannot sign, and a captured
// response cannot be replayed to a new request because the nonce is fresh.
// This is symmetric authentication of the endpoint, not TLS: the body is
// still readable on the link and the bearer token is still replayable.
const HOST_SCOPED_OPS = Object.freeze(new Set([
  'registerHost', 'claim', 'renew', 'release', 'reserveAction', 'settleAction'
]));

export function createMandateAuthorityServer({ ledgerPath, scope, clock = Date.now, maxSlots = 16, host = '127.0.0.1', principals = null, responseKey = null } = {}) {
  if (!principals || typeof principals.verify !== 'function' || typeof principals.requireCapability !== 'function') {
    deny('AUTHORITY_PRINCIPALS_REQUIRED');
  }
  if (responseKey !== null && (!Buffer.isBuffer(responseKey) || responseKey.length < 32)) {
    deny('INVALID_AUTHORITY_RESPONSE_KEY');
  }
  const authority = createMandateAuthority({ ledgerPath, scope, clock, maxSlots });
  const tenant = scope?.tenant;

  // Resolve the caller's principal from the request. A token that does not
  // verify is a refusal, never a fallback to an anonymous caller.
  function authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) deny('AUTHORITY_UNAUTHENTICATED');
    const token = header.slice('Bearer '.length);
    if (token.length === 0) deny('AUTHORITY_UNAUTHENTICATED');
    let principal;
    try { principal = principals.verify(token); } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_PRINCIPAL_TOKEN';
      deny(/^CAPABILITY_/.test(code) ? code : 'AUTHORITY_UNAUTHENTICATED');
    }
    if (principal.tenant !== tenant) deny('AUTHORITY_TENANT_MISMATCH');
    principals.requireCapability(principal, 'mission.execute');
    return principal.subject;
  }

  const server = createServer(async (req, res) => {
    const nonce = req.headers['x-authority-nonce'];
    const send = (status, body) => {
      const payload = JSON.stringify(body);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
      if (responseKey !== null) {
        if (typeof nonce !== 'string' || !NONCE.test(nonce)) {
          const refusal = JSON.stringify({ error: 'AUTHORITY_NONCE_REQUIRED' });
          res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(refusal) });
          res.end(refusal);
          return;
        }
        headers['X-Authority-Signature'] = responseSignature(responseKey, nonce, status, payload);
      }
      res.writeHead(status, headers);
      res.end(payload);
    };
    const refusal = code => {
      const status = /^AUTHORITY_UNAUTHENTICATED$/.test(code) ? 401
        : /^AUTHORITY_HOST_MISMATCH$|^AUTHORITY_TENANT_MISMATCH$|^CAPABILITY_DENIED$/.test(code) ? 403
        : /^INVALID_|^UNKNOWN_AUTHORITY_OP$|^BODY_TOO_LARGE$|^INVALID_JSON$/.test(code) ? 400
        : 409;
      return send(status, { error: code });
    };
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, schema: MANDATE_AUTHORITY_SCHEMA, authenticated: true });
      if (req.method === 'GET' && req.url === '/verify') {
        authenticate(req);
        return send(200, authority.verify());
      }
      if (req.method === 'GET' && req.url.startsWith('/events')) {
        authenticate(req);
        const limit = Number(new URL(req.url, 'http://authority').searchParams.get('limit') ?? 200);
        return send(200, { events: authority.events(limit) });
      }
      if (req.method !== 'POST' || req.url !== '/call') return send(404, { error: 'NOT_FOUND' });
      const hostId = authenticate(req);
      const body = await readBody(req);
      if (!plain(body) || typeof body.op !== 'string') return send(400, { error: 'INVALID_AUTHORITY_REQUEST' });
      if (HOST_SCOPED_OPS.has(body.op) && (!plain(body.args) || body.args.hostId !== hostId)) {
        return send(403, { error: 'AUTHORITY_HOST_MISMATCH' });
      }
      return send(200, { result: authority.invoke(body.op, body.args) });
    } catch (error) {
      return refusal(error instanceof Error ? error.message : 'AUTHORITY_ERROR');
    }
  });

  return {
    server,
    authority,
    ledger: authority.ledger,
    authenticated: true,
    responseSigned: responseKey !== null,
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
      return server.address().port;
    },
    async close() {
      await new Promise(resolve => server.close(resolve));
      authority.close();
    }
  };
}