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
// given a token, so the authority can authenticate the host, but the client
// does not authenticate the authority in return — there is no TLS and no
// server certificate, so a hostile server on the same URL would be believed
// and a token read off the plaintext loopback link can be replayed. There is
// no retry, so one failed request is one failed call; and a timeout that fires
// after the authority applied a write is indistinguishable from one that fired
// before, which is why the authority's operations are the ledger's
// idempotent-by-key calls and not blind mutations.
const deny = code => { throw Error(code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

export function openMandateAuthorityClient({ url, token = null, timeoutMs = 5000 } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/.test(url)) deny('INVALID_AUTHORITY_URL');
  if (token !== null && (typeof token !== 'string' || token.length < 8 || token.length > 4096)) deny('INVALID_AUTHORITY_TOKEN');
  if (!integer(timeoutMs, 100, 60000)) deny('INVALID_AUTHORITY_TIMEOUT');
  const base = url.replace(/\/$/, '');
  const auth = token === null ? {} : { Authorization: 'Bearer ' + token };

  async function request(path, init) {
    let response;
    try {
      response = await fetch(base + path, { ...init, headers: { ...auth, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      // A severed link, a refused connection and a timeout are one fact from
      // the host's point of view: it could not reach the arbiter.
      deny('MANDATE_AUTHORITY_UNREACHABLE');
    }
    let body;
    try { body = await response.json(); } catch { body = {}; }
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