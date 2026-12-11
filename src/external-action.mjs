// The external action surface.
//
// Every action that leaves this machine goes through here, and every one of
// them carries the same three things:
//
//   * a derived idempotency key, so a retry cannot become a second write;
//   * a receipt, so the operator can see what was actually done;
//   * an audit entry, so the record exists even when the caller does not.
//
// The point of one surface is that these three are not a property of any
// particular subsystem. The connector transport had an idempotency key and a
// receipt and an audit entry, and so did the execution runtime and the
// browser runtime, and each of them had its own shape, its own review gate
// and its own idea of what was allowed. A system that has three egress paths
// and no shared contract for them has three chances to get the fourth wrong.
//
// So this module owns the contract:
//
//   * the key is derived, never supplied, from the scope, the origin, the
//     method, the path and the body;
//   * the receipt is one schema, whatever produced the action;
//   * the audit entry names the action, the origin and the key, and never
//     the credential.
//
// The controls around it are the ones an egress path needs and does not
// usually have:
//
//   * a per-origin allowlist of paths and methods, declared by the operator;
//   * a per-origin rate limit, so a loop cannot be turned into a flood;
//   * a credential binding, so the secret that goes out is named by an
//     identifier and resolved at the moment of use;
//   * a review gate, so an action does not go out because a function returned;
//   * a gate hook, so a caller can be required to hold a verified outcome
//     before the surface will act at all.
//
// Egress is denied by default. A public origin is refused outright unless the
// operator has declared an egress review, the origin is https, and the origin
// is bound to a credential — because a public origin carrying a secret in
// plaintext is not a feature, it is a disclosure.
//
// The response of an external origin is outside the trust root the moment it
// arrives, so it is screened before it can be placed in front of a model.
//
// What this does not close: the surface constrains what an action may be, not
// what the origin does with it. A reviewed request to an allowlisted origin
// is still a request an origin can answer with anything, and the screening
// catches an instruction aimed at the model, not a lie. The rate limit is per
// origin and per surface instance, so it is not a limit on the origin's
// capacity and not a limit on another surface's use of the same origin. The
// gate hook is supplied by the caller, so the surface enforces that the
// caller answered the question and not that the answer was right.
import { createHash, randomUUID } from 'node:crypto';
import { createGuardedContext, createContextScreener, WITHHELD_MARKER } from './guarded-context.mjs';

export const EXTERNAL_ACTION_SCHEMA = 'eternyx-external-action-v1';
export const EXTERNAL_ACTION_RECEIPT_SCHEMA = 'eternyx-external-action-receipt-v1';

// The boundary this module owns.
//
// The response of an external origin is outside the trust root the moment it
// arrives, and it goes to a model as soon as somebody shows it to one. So it
// is screened before it can be shown, and the receipt keeps the withheld bytes
// only as a hash.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'external-action.response',
  kind: 'external action response',
  screening: 'guarded-context',
  delegates: null,
  note: 'The response of an external origin is screened before it can be shown to a model, and a withheld response is carried as a hash rather than as text.'
});

const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const digest = value => createHash('sha256').update(value).digest('hex');
const sameScope = (a, b) => a.actor === b.actor && a.tenant === b.tenant;
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MAX_BODY = 262144;

// The idempotency key.
//
// It is derived, never supplied. The caller cannot choose it, so it cannot
// choose to make two different actions share a key, and it cannot choose to
// make the same action look like two. The scope is part of it, so one
// tenant's action can never replay another's.
export function deriveActionKey({ scope, originId, method, path, bodyHash }) {
  return digest(JSON.stringify({ scope, originId, method, path, bodyHash }));
}

// The canonical receipt.
//
// One schema, whatever produced the action. A receipt that cannot say which
// key it belongs to, which origin it went to and whether it was an external
// action is not a receipt the operator can use.
export function actionReceipt(body) {
  const complete = {
    schema: EXTERNAL_ACTION_RECEIPT_SCHEMA,
    actionId: body.actionId,
    idempotencyKey: body.idempotencyKey,
    originId: body.originId,
    method: body.method,
    path: body.path,
    credentialId: body.credentialId ?? null,
    status: body.status,
    responseHash: body.responseHash,
    payload: body.payload ?? null,
    modelContext: body.modelContext ?? null,
    withheld: body.withheld ?? null,
    externalActions: true
  };
  return Object.freeze({ ...complete, resultHash: digest(JSON.stringify(complete)) });
}

// Whether a receipt is an external action receipt.
//
// This is the shape check the release gate uses to prove that an action
// carries the three things it is supposed to carry.
export function isExternalActionReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.schema !== EXTERNAL_ACTION_RECEIPT_SCHEMA) return false;
  if (receipt.externalActions !== true) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.idempotencyKey ?? ''))) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.responseHash ?? ''))) return false;
  if (!/^[0-9a-f]{64}$/.test(String(receipt.resultHash ?? ''))) return false;
  if (!label(receipt.originId) || !label(receipt.actionId)) return false;
  if (!METHODS.includes(receipt.method)) return false;
  if (typeof receipt.path !== 'string' || !receipt.path.startsWith('/')) return false;
  if (!Number.isSafeInteger(receipt.status)) return false;
  return true;
}

// Create the surface.
//
// The origins are the operator's declaration: which hosts this system may
// reach, on which paths, with which methods, with which credential, and how
// often. The transport is injected, so the surface can be exercised without a
// network and without an origin.
export function createExternalActionSurface({
  mode = 'locked',
  origins = [],
  egressReviewId = null,
  credentials = null,
  authority = null,
  audit = null,
  fetchImpl = null,
  gate = null,
  clock = Date.now,
  timeoutMs = 5000,
  maxBytes = 262144,
  context = null
} = {}) {
  if (mode !== 'offline-rehearsal' && mode !== 'operator-egress') deny('EXTERNAL_ACTION_LOCKED');
  if (!Array.isArray(origins) || origins.length < 1 || origins.length > 16) deny('EXTERNAL_INVALID_CONFIG');
  if (typeof clock !== 'function' || !integer(timeoutMs, 100, 30000) || !integer(maxBytes, 1024, MAX_BODY)) deny('EXTERNAL_INVALID_CONFIG');
  if (audit !== undefined && audit !== null && typeof audit.append !== 'function') deny('EXTERNAL_INVALID_CONFIG');
  if (authority === null || typeof authority.verify !== 'function') deny('EXTERNAL_IDENTITY_REQUIRED');
  if (typeof fetchImpl !== 'function') deny('EXTERNAL_INVALID_CONFIG');
  if (credentials !== null && typeof credentials.resolve !== 'function') deny('EXTERNAL_INVALID_CONFIG');
  if (gate !== null && typeof gate !== 'function') deny('EXTERNAL_INVALID_CONFIG');
  if (mode === 'operator-egress' && (typeof egressReviewId !== 'string' || egressReviewId.length === 0 || egressReviewId.length > 200)) deny('EXTERNAL_EGRESS_REVIEW_REQUIRED');

  if (context === null) context = createContextScreener(createGuardedContext());
  if (typeof context.screen !== 'function') deny('EXTERNAL_INVALID_CONFIG');

  const allowed = new Map();
  const runs = new Map();
  const events = new Map();
  const receipts = new Map();
  const windows = new Map();
  const requestCounts = new Map();
  // The body of an action, held apart from the manifest.
  //
  // The manifest is what a reviewer approves, and it carries the hash of the
  // body rather than the body. The body itself is kept here so that it can be
  // sent, and it is dropped when the action completes.
  const bodies = new Map();
  let last = -1;

  function now() {
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 300000) || t < last) deny('EXTERNAL_INVALID_CLOCK');
    last = t;
    return t;
  }

  for (const origin of origins) {
    if (!exact(origin, ['id', 'origin', 'paths', 'methods', 'credentialId', 'rateLimit'])) deny('EXTERNAL_INVALID_CONFIG');
    if (!label(origin.id) || allowed.has(origin.id)) deny('EXTERNAL_INVALID_CONFIG');
    let url;
    try { url = new URL(origin.origin); } catch { deny('EXTERNAL_INVALID_CONFIG'); }
    if (!Array.isArray(origin.paths) || origin.paths.length < 1 || origin.paths.length > 32) deny('EXTERNAL_INVALID_CONFIG');
    if (!origin.paths.every(path => typeof path === 'string' && path.startsWith('/') && path.length <= 200 && !path.includes('..'))) deny('EXTERNAL_INVALID_CONFIG');
    if (!Array.isArray(origin.methods) || origin.methods.length < 1 || origin.methods.length > METHODS.length) deny('EXTERNAL_INVALID_CONFIG');
    if (!origin.methods.every(method => METHODS.includes(method))) deny('EXTERNAL_INVALID_CONFIG');
    if (origin.credentialId !== null && !label(origin.credentialId)) deny('EXTERNAL_INVALID_CONFIG');
    if (!exact(origin.rateLimit, ['max', 'windowMs'])) deny('EXTERNAL_INVALID_CONFIG');
    if (!integer(origin.rateLimit.max, 1, 10000) || !integer(origin.rateLimit.windowMs, 1000, 3600000)) deny('EXTERNAL_INVALID_CONFIG');

    const loopback = url.protocol === 'http:' && LOOPBACK.includes(url.hostname);
    if (!loopback) {
      // A public origin is refused outright in rehearsal mode: the point of
      // the rehearsal is that the surface is exercised without the world.
      if (mode !== 'operator-egress') deny('EXTERNAL_ORIGIN_DENIED');
      // A credential must never travel in plaintext.
      if (url.protocol !== 'https:') deny('EXTERNAL_ORIGIN_DENIED');
      // Public egress must be credentialed.
      if (origin.credentialId === null) deny('EXTERNAL_CREDENTIAL_REQUIRED');
    } else if (url.protocol !== 'http:') {
      deny('EXTERNAL_ORIGIN_DENIED');
    }

    allowed.set(origin.id, {
      id: origin.id,
      origin: url.origin,
      paths: [...origin.paths],
      methods: [...origin.methods],
      credentialId: origin.credentialId,
      rateLimit: { max: origin.rateLimit.max, windowMs: origin.rateLimit.windowMs }
    });
  }

  function principalFor(token) {
    return authority.verify(token);
  }

  function scopeOf(principal) {
    return { actor: principal.subject, tenant: principal.tenant };
  }

  function capabilityFor(method) {
    return method === 'GET' ? 'connect.read' : 'connect.write';
  }

  // The path allowlist.
  //
  // It matches exactly. A prefix match would let a declared `/ledger` reach
  // `/ledger/secrets`, which is a path nobody reviewed and a path an origin
  // can turn into anything; an operator who wants two paths declares two
  // paths.
  function pathAllowed(origin, path) {
    return origin.paths.includes(path);
  }

  // The rate limit.
  //
  // It is a fixed window per origin, and it is consumed by a request and not
  // by a review, so an operator who reviews twenty actions does not spend
  // twenty requests. A replay does not consume it either: a replay issues no
  // request.
  function consumeRateLimit(origin) {
    const t = now();
    const window = windows.get(origin.id);
    if (!window || t >= window.startedAt + origin.rateLimit.windowMs) {
      windows.set(origin.id, { startedAt: t, used: 1 });
      requestCounts.set(origin.id, (requestCounts.get(origin.id) ?? 0) + 1);
      return true;
    }
    if (window.used >= origin.rateLimit.max) return false;
    window.used += 1;
    requestCounts.set(origin.id, (requestCounts.get(origin.id) ?? 0) + 1);
    return true;
  }

  // Prepare an action.
  //
  // Preparation is where the refusals happen, because preparation is before
  // the review and before the request. Nothing is sent, nothing is reserved
  // and no rate limit is spent.
  function prepare(request) {
    if (!exact(request, ['token', 'originId', 'method', 'path', 'body'])) deny('EXTERNAL_INVALID_REQUEST');
    const principal = principalFor(request.token);
    const method = request.method;
    if (!METHODS.includes(method)) deny('EXTERNAL_METHOD_DENIED');
    const origin = allowed.get(request.originId);
    if (!origin) deny('EXTERNAL_ORIGIN_DENIED');
    if (!origin.methods.includes(method)) deny('EXTERNAL_METHOD_DENIED');
    if (typeof request.path !== 'string' || !request.path.startsWith('/') || request.path.length > 200) deny('EXTERNAL_PATH_DENIED');
    if (request.path.includes('..') || request.path.includes('\0') || /\s/.test(request.path)) deny('EXTERNAL_PATH_DENIED');
    if (!pathAllowed(origin, request.path)) deny('EXTERNAL_PATH_DENIED');
    if (!principal.capabilities.includes(capabilityFor(method))) deny('CAPABILITY_DENIED');

    let body = null;
    let bodyHash = null;
    if (request.body !== undefined && request.body !== null) {
      if (method === 'GET') deny('EXTERNAL_METHOD_DENIED');
      const encoded = JSON.stringify(request.body);
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maxBytes) deny('EXTERNAL_INPUT_LIMIT');
      body = encoded;
      bodyHash = digest(encoded);
    }

    const scope = scopeOf(principal);
    const key = deriveActionKey({ scope, originId: origin.id, method, path: request.path, bodyHash });

    // The gate. A caller that must hold a verified outcome says so here, and
    // the surface refuses to prepare the action when the answer is no.
    if (gate !== null) {
      let answer;
      try { answer = gate({ scope, originId: origin.id, method, path: request.path, bodyHash }); } catch { answer = { allowed: false, reason: 'GATE_FAILED' }; }
      if (!answer || answer.allowed !== true) deny('EXTERNAL_GATE_REFUSED');
    }

    const manifest = {
      schema: EXTERNAL_ACTION_SCHEMA,
      originId: origin.id,
      method,
      path: request.path,
      bodyHash,
      scope,
      principalId: principal.tokenId,
      capability: capabilityFor(method),
      // The identifier of the credential, never the credential. The reviewer
      // sees which secret will be attached; the secret does not exist yet.
      credentialId: origin.credentialId,
      idempotencyKey: key,
      externalActions: true
    };
    const reviewHash = digest(JSON.stringify(manifest));

    // The same action asked for twice is the same action.
    if (events.has(key)) {
      const prior = runs.get(events.get(key));
      if (!prior) deny('EXTERNAL_EVENT_CONFLICT');
      if (prior.reviewHash !== reviewHash) deny('EXTERNAL_EVENT_CONFLICT');
      return structuredClone(prior);
    }

    const t = now();
    const run = {
      id: randomUUID(),
      manifest,
      reviewHash,
      idempotencyKey: key,
      state: 'awaiting_review',
      createdAt: t,
      expiresAt: t + 300000,
      result: null
    };
    runs.set(run.id, run);
    events.set(key, run.id);
    bodies.set(run.id, body);
    if (audit) audit.append(scope, 'external.action.requested', { actionId: run.id, originId: origin.id, method, path: request.path, idempotencyKey: key });
    return structuredClone(run);
  }

  // Execute an approved action.
  async function execute(approval) {
    if (!exact(approval, ['token', 'id', 'reviewHash', 'confirmation'])) deny('EXTERNAL_INVALID_APPROVAL');
    const principal = principalFor(approval.token);
    const run = runs.get(approval.id);
    if (!run) deny('EXTERNAL_RUN_DENIED');
    if (!sameScope(scopeOf(principal), run.manifest.scope)) deny('EXTERNAL_SCOPE_DENIED');

    // A completed run replays its receipt instead of issuing the call again.
    if (run.state === 'completed' && run.result) return structuredClone(run);
    // A failed run may be executed again: the action was reviewed, the body
    // has not changed and the key has not changed, so the retry is the same
    // reviewed action with the same key, and the origin can recognise it.
    if (run.state !== 'awaiting_review' && run.state !== 'failed') deny('EXTERNAL_RUN_INACTIVE');

    const t = now();
    if (t >= run.expiresAt) { run.state = 'expired'; deny('EXTERNAL_RUN_EXPIRED'); }
    if (approval.reviewHash !== run.reviewHash || approval.confirmation !== 'APPROVE ' + run.reviewHash) deny('EXTERNAL_APPROVAL_REQUIRED');

    const origin = allowed.get(run.manifest.originId);
    if (!origin) deny('EXTERNAL_ORIGIN_DENIED');
    if (!principal.capabilities.includes(run.manifest.capability)) deny('CAPABILITY_DENIED');

    // A replay returns the first receipt and issues no second request, so it
    // must not consume the rate limit either.
    const prior = receipts.get(run.idempotencyKey);
    if (prior) {
      run.state = 'completed';
      run.result = structuredClone(prior);
      return structuredClone(run);
    }

    // The credential is resolved here, at the moment of use, and it is
    // attached to the request and to nothing else.
    //
    // It is resolved before the rate limit is spent, because an action that
    // cannot be sent is not a request: a refusal for a missing credential
    // must not cost the caller one of its requests.
    const headers = { accept: 'application/json' };
    if (run.manifest.bodyHash !== null) headers['content-type'] = 'application/json';
    if (origin.credentialId !== null) {
      if (credentials === null) deny('EXTERNAL_CREDENTIAL_REQUIRED');
      const credential = credentials.resolve({ scope: run.manifest.scope, originId: origin.id, credentialId: origin.credentialId });
      if (!credential || typeof credential.name !== 'string' || typeof credential.value !== 'string') deny('EXTERNAL_CREDENTIAL_REQUIRED');
      headers[credential.name] = credential.value;
    }

    // The rate limit is consumed by the request, and a refused action is not
    // a spent request: the review stays pending and can be executed later.
    if (!consumeRateLimit(origin)) {
      if (audit) audit.append(run.manifest.scope, 'external.action.rate_limited', { actionId: run.id, originId: origin.id, idempotencyKey: run.idempotencyKey });
      deny('EXTERNAL_RATE_LIMITED');
    }

    run.state = 'running';
    const target = new URL(run.manifest.path, origin.origin);
    let response;
    try {
      response = await fetchImpl(new Request(target, {
        method: run.manifest.method,
        headers,
        body: run.manifest.bodyHash === null ? undefined : (bodies.get(run.id) ?? undefined),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      }));
    } catch { run.state = 'failed'; deny('EXTERNAL_TRANSPORT_FAILED'); }

    if (!response || typeof response.status !== 'number' || typeof response.text !== 'function') { run.state = 'failed'; deny('EXTERNAL_TRANSPORT_FAILED'); }
    const declared = Number(response.headers?.get?.('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) { run.state = 'failed'; deny('EXTERNAL_RESPONSE_LIMIT'); }
    let text;
    try { text = await response.text(); } catch { run.state = 'failed'; deny('EXTERNAL_TRANSPORT_FAILED'); }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) { run.state = 'failed'; deny('EXTERNAL_RESPONSE_LIMIT'); }
    let payload = null;
    if (text.length > 0) {
      // The body is parsed when it can be, and it is never a reason to throw
      // the outcome away: an origin that answers with something unexpected has
      // still answered, and the receipt is the proof of what happened.
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    if (!response.ok) { run.state = 'failed'; deny('EXTERNAL_RESPONSE_STATUS'); }

    // The response is outside the trust root, so it is screened before it can
    // be shown to a model. The receipt keeps the bytes only when they were
    // admitted: a receipt that carried the withheld bytes would put the
    // injection back on the path the screening just closed.
    const screened = context.screen({ source: 'external-action', id: origin.id, content: text });
    const receipt = actionReceipt({
      actionId: run.id,
      idempotencyKey: run.idempotencyKey,
      originId: origin.id,
      method: run.manifest.method,
      path: run.manifest.path,
      credentialId: origin.credentialId,
      status: response.status,
      responseHash: digest(text),
      payload: screened.shown ? payload : null,
      modelContext: screened.shown ? text : WITHHELD_MARKER,
      withheld: screened.shown ? null : { reason: screened.reason, digest: screened.digest }
    });
    receipts.set(run.idempotencyKey, receipt);
    run.state = 'completed';
    run.result = receipt;
    bodies.delete(run.id);
    if (audit) audit.append(run.manifest.scope, 'external.action.completed', { actionId: run.id, originId: origin.id, status: response.status, idempotencyKey: run.idempotencyKey, responseHash: receipt.responseHash });
    return structuredClone(run);
  }

  function cancel(token, id) {
    const principal = principalFor(token);
    const run = runs.get(id);
    if (!run) deny('EXTERNAL_RUN_DENIED');
    if (!sameScope(scopeOf(principal), run.manifest.scope)) deny('EXTERNAL_SCOPE_DENIED');
    if (run.state !== 'awaiting_review') deny('EXTERNAL_RUN_INACTIVE');
    run.state = 'cancelled';
    return structuredClone(run);
  }

  function inspect(token, id) {
    const principal = principalFor(token);
    const run = runs.get(id);
    if (!run) deny('EXTERNAL_RUN_DENIED');
    if (!sameScope(scopeOf(principal), run.manifest.scope)) deny('EXTERNAL_SCOPE_DENIED');
    return structuredClone(run);
  }

  // What this system is allowed to reach.
  function catalog() {
    return [...allowed.values()].map(origin => ({
      id: origin.id,
      origin: origin.origin,
      paths: [...origin.paths],
      methods: [...origin.methods],
      credentialId: origin.credentialId,
      rateLimit: { ...origin.rateLimit }
    }));
  }

  // What the surface did. The request counts are the number of requests that
  // left, which is not the number of actions that were reviewed.
  function stats() {
    return {
      actions: runs.size,
      receipts: receipts.size,
      requests: [...requestCounts.entries()].map(([originId, count]) => ({ originId, requests: count }))
    };
  }

  return Object.freeze({ prepare, execute, cancel, inspect, catalog, stats });
}
