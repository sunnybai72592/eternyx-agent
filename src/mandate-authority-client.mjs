// The remote mandate ledger.
//
// A host does not care whether its ledger is a file beside it or an authority
// across a socket; it cares that the same calls answer the same way. This
// client gives a host the ledger's surface over HTTP, so `src/mandate-host.mjs`
// can be pointed at either without a second code path.
//
// The important property is failure. A ledger that cannot be reached must
// throw, not return a comfortable default: a host that cannot ask the
// arbiter whether an action is already reserved must not decide for itself.
// Every transport failure — a severed proxy, a refused connection, a timeout —
// becomes `MANDATE_AUTHORITY_UNREACHABLE`, and every ledger refusal is raised
// with the ledger's own code, so the host sees `FENCE_STALE` and
// `GRANT_DENIED` exactly as it would against a local store.
//
// What this does not close: the client presents a signed principal when it is
// given a token, so the authority can authenticate the host, and when it is
// given the response key it verifies the authority's signature over a fresh
// nonce and the exact response body, so an impostor that cannot sign is
// refused. The response key is symmetric and shared with the hosts, so a host
// holding it could also sign as the authority; there is no TLS, so the link is
// still readable and a token read off it can be replayed. There is no retry,
// so one failed request is one failed call; and a timeout that fires after the
// authority applied a write is indistinguishable from one that fired before,
// which is why the authority's operations are the ledger's idempotent-by-key
// calls and not blind mutations.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const deny = code => { throw Error(code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const responseSignature = (key, nonce, status, payload) => createHmac('sha256', key).update(`${nonce}\n${status}\n${sha256(payload)}`).digest('hex');

export function openMandateAuthorityClient({ url, token = null, authorityKey = null, timeoutMs = 5000 } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/.test(url)) deny('INVALID_AUTHORITY_URL');
  if (token !== null && (typeof token !== 'string' || token.length < 8 || token.length > 4096)) deny('INVALID_AUTHORITY_TOKEN');
  if (authorityKey !== null && (!Buffer.isBuffer(authorityKey) || authorityKey.length < 32)) deny('INVALID_AUTHORITY_RESPONSE_KEY');
  if (!integer(timeoutMs, 100, 60000)) deny('INVALID_AUTHORITY_TIMEOUT');
  const base = url.replace(/\/$/, '');
  const auth = token === null ? {} : { Authorization: 'Bearer ' + token };

  async function request(path, init) {
    // A fresh nonce per request means a captured signed response cannot be
    // replayed to a later call.
    const nonce = randomBytes(16).toString('hex');
    let response;
    try {
      response = await fetch(base + path, {
        ...init,
        headers: { ...auth, ...(init.headers ?? {}), 'X-Authority-Nonce': nonce },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      // A severed link, a refused connection and a timeout are one fact from
      // the host's point of view: it could not reach the arbiter.
      deny('MANDATE_AUTHORITY_UNREACHABLE');
    }
    const text = await response.text();
    if (authorityKey !== null) {
      const provided = response.headers.get('x-authority-signature');
      if (typeof provided !== 'string' || !/^[0-9a-f]{64}$/.test(provided)) deny('MANDATE_AUTHORITY_UNVERIFIED');
      const expected = responseSignature(authorityKey, nonce, response.status, text);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'))) deny('MANDATE_AUTHORITY_UNVERIFIED');
    }
    let body;
    try { body = JSON.parse(text); } catch { body = {}; }
    if (!response.ok) deny(body.error || 'MANDATE_AUTHORITY_ERROR');
    return body;
  }

  async function call(op, args) {
    const body = await request('/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(args === undefined ? { op } : { op, args })
    });
    return body.result;
  }

  async function verify() {
    return request('/verify', { method: 'GET' });
  }

  async function events(limit = 200) {
    const body = await request('/events?limit=' + encodeURIComponent(limit), { method: 'GET' });
    return body.events;
  }

  return Object.freeze({
    registerHost: request_ => call('registerHost', request_),
    retireHost: hostId => call('retireHost', { hostId }),
    installMandate: request_ => call('installMandate', request_),
    retireMandate: mandateId => call('retireMandate', { mandateId }),
    claim: request_ => call('claim', request_),
    renew: request_ => call('renew', request_),
    release: request_ => call('release', request_),
    reserveAction: request_ => call('reserveAction', request_),
    settleAction: request_ => call('settleAction', request_),
    resolveAction: request_ => call('resolveAction', request_),
    actions: mandateId => call('actions', mandateId === undefined ? {} : { mandateId }),
    grants: mandateId => call('grants', mandateId === undefined ? {} : { mandateId }),
    mandates: () => call('mandates', {}),
    hosts: () => call('hosts', {}),
    reap: () => call('reap', {}),
    verify,
    events,
    close: () => { /* the client holds no socket; each call opens and closes one */ }
  });
}