import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

// The partition lease authority.
//
// Every other lease in this repository is arbitrated inside one process or
// inside one database file. That is a real contract, and it cannot answer the
// question a network partition asks: when the link between a host and the
// authority is gone, does the host keep the work, and does the authority give
// it to somebody else safely?
//
// This is a lease authority that lives on its own TCP port, so a host reaches
// it over a real socket that can really be cut. The rules are the rules the
// rest of the system already uses:
//
//   * a lease is held by one holder at a time, and a second claimant is told
//     who holds it rather than silently taking it;
//   * a takeover is a strictly higher fence, so a host that was replaced
//     cannot settle the work under the fence it once owned;
//   * an expired lease is takeable, because a holder that cannot reach the
//     authority cannot renew, and the whole point of a lease is that it ends;
//   * every acquire, renewal, release, takeover and settlement is a
//     hash-chained event, and the chain verifies or the authority refuses to
//     report it;
//   * the holder is a label the caller supplies, and this authority is
//     honest that a label is not an authenticated principal.
//
// What this does not close: the authority is one process on one machine, so
// "another network" is loopback and not a real network; the holder label is
// not an authenticated principal, so a host that can name itself can claim a
// slot; the clock is this process's clock, so clock skew between hosts is not
// exercised; and a partition that lasts longer than the lease is
// indistinguishable from a dead host, which is the lease's design and not a
// bug, but it means a slow host loses its work.
export const PARTITION_LEASE_SCHEMA = 'eternyx-partition-lease-v1';

const GENESIS = '0'.repeat(64);
const MAX_BODY = 65536;
const deny = code => { throw new Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');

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

export function createPartitionLeaseAuthority({ clock = Date.now, defaultTtlMs = 5000 } = {}) {
  if (typeof clock !== 'function') deny('INVALID_AUTHORITY_CLOCK');
  if (!integer(defaultTtlMs, 200, 600000)) deny('INVALID_AUTHORITY_TTL');

  // key = tenant + '/' + work. A lease is the current grant; `fence` is the
  // highest fence ever issued for the work, so a takeover is always higher
  // even after a release or a settlement.
  const leases = new Map();
  const fences = new Map();
  const events = [];
  let head = GENESIS;

  function appendEvent(kind, detail) {
    const seq = events.length + 1;
    const at = clock();
    const payload = JSON.stringify(detail ?? null);
    const payloadHash = sha(payload);
    const entryHash = sha(['partition-lease-v1', seq, at, kind, payloadHash, head].join('\u0000'));
    events.push({ seq, at, kind, detail, payloadHash, prevHash: head, entryHash });
    head = entryHash;
    return { seq, entryHash };
  }

  function key(tenant, work) { return tenant + '/' + work; }

  function current(tenant, work) { return leases.get(key(tenant, work)) ?? null; }

  // The grant as an operator reads it.
  function view(lease) {
    if (!lease) return null;
    return {
      tenant: lease.tenant, work: lease.work, holder: lease.holder, fence: lease.fence,
      state: lease.state, expiresAt: lease.expiresAt, result: lease.result
    };
  }

  function acquire({ tenant, work, holder, ttlMs = defaultTtlMs }) {
    if (!label(tenant) || !label(work) || !label(holder)) deny('INVALID_LEASE_REQUEST');
    if (!integer(ttlMs, 200, 600000)) deny('INVALID_LEASE_TTL');
    const t = clock();
    const lease = current(tenant, work);
    if (lease && lease.state === 'leased' && lease.expiresAt > t) {
      if (lease.holder === holder) {
        lease.expiresAt = t + ttlMs;
        appendEvent('lease.renewed', { tenant, work, holder, fence: lease.fence, expiresAt: lease.expiresAt });
        return { granted: true, takeover: false, ...view(lease) };
      }
      appendEvent('lease.refused', { tenant, work, holder, fence: lease.fence, reason: 'LEASE_HELD', heldBy: lease.holder });
      const error = new Error('LEASE_HELD');
      error.status = 409;
      error.detail = { error: 'LEASE_HELD', holder: lease.holder, fence: lease.fence };
      throw error;
    }
    const fence = (fences.get(key(tenant, work)) ?? 0) + 1;
    fences.set(key(tenant, work), fence);
    const takeover = lease !== null && lease.fence !== fence;
    const previousHolder = lease ? lease.holder : null;
    const next = { tenant, work, holder, fence, state: 'leased', expiresAt: t + ttlMs, result: null };
    leases.set(key(tenant, work), next);
    appendEvent(takeover ? 'lease.taken-over' : 'lease.acquired', { tenant, work, holder, fence, expiresAt: next.expiresAt, previousHolder });
    return { granted: true, takeover, previousHolder, ...view(next) };
  }

  // A renewal, a release and a settlement all check the same three things:
  // the lease exists, it is held by this holder, and the fence is the one
  // this holder was granted. A host that cannot reach the authority cannot
  // renew, and a host that was replaced fails the fence check.
  function requireHolder({ tenant, work, holder, fence }) {
    if (!label(tenant) || !label(work) || !label(holder)) deny('INVALID_LEASE_REQUEST');
    if (!integer(fence, 1, Number.MAX_SAFE_INTEGER)) deny('INVALID_LEASE_REQUEST');
    const lease = current(tenant, work);
    if (!lease) return { lease: null, error: 'LEASE_LOST' };
    if (lease.fence !== fence) return { lease, error: 'FENCE_STALE' };
    if (lease.holder !== holder) return { lease, error: 'LEASE_LOST' };
    if (lease.state !== 'leased') return { lease, error: 'LEASE_LOST' };
    if (lease.expiresAt <= clock()) return { lease, error: 'LEASE_EXPIRED' };
    return { lease, error: null };
  }

  function refuse(tenant, work, holder, fence, reason) {
    appendEvent('lease.refused', { tenant, work, holder, fence, reason });
    const error = new Error(reason);
    error.status = 409;
    error.detail = { error: reason, fence: current(tenant, work)?.fence ?? null };
    throw error;
  }

  function renew({ tenant, work, holder, fence, ttlMs = defaultTtlMs }) {
    if (!integer(ttlMs, 200, 600000)) deny('INVALID_LEASE_TTL');
    const { lease, error } = requireHolder({ tenant, work, holder, fence });
    if (error) refuse(tenant, work, holder, fence, error);
    lease.expiresAt = clock() + ttlMs;
    appendEvent('lease.renewed', { tenant, work, holder, fence, expiresAt: lease.expiresAt });
    return { renewed: true, ...view(lease) };
  }

  function release({ tenant, work, holder, fence }) {
    const { lease, error } = requireHolder({ tenant, work, holder, fence });
    if (error) refuse(tenant, work, holder, fence, error);
    lease.state = 'released';
    appendEvent('lease.released', { tenant, work, holder, fence });
    return { released: true, ...view(lease) };
  }

  function settle({ tenant, work, holder, fence, output }) {
    if (typeof output !== 'string' || output.length > 4096) deny('INVALID_LEASE_OUTPUT');
    const { lease, error } = requireHolder({ tenant, work, holder, fence });
    if (error) refuse(tenant, work, holder, fence, error);
    lease.state = 'settled';
    lease.result = output;
    appendEvent('lease.settled', { tenant, work, holder, fence, output });
    return { settled: true, ...view(lease) };
  }

  // Recompute the whole chain. Verification fails closed at the first break.
  function verify() {
    let prev = GENESIS;
    for (const e of events) {
      const payloadHash = sha(JSON.stringify(e.detail));
      if (payloadHash !== e.payloadHash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: events.length };
      if (e.prevHash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: events.length };
      const expected = sha(['partition-lease-v1', e.seq, e.at, e.kind, e.payloadHash, e.prevHash].join('\u0000'));
      if (expected !== e.entryHash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: events.length };
      prev = e.entryHash;
    }
    if (head !== prev) return { valid: false, brokenAt: events.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: events.length };
    return { valid: true, brokenAt: null, reason: null, entries: events.length, headHash: prev };
  }

  function eventsView() {
    return events.map(e => ({ seq: e.seq, at: e.at, kind: e.kind, detail: e.detail, entryHash: e.entryHash }));
  }

  function close() { /* no sockets of our own */ }

  return Object.freeze({ acquire, renew, release, settle, current, verify, events: eventsView, view, close });
}

// The HTTP surface over the authority, so a host can reach it over a socket.
export function createPartitionLeaseServer({ clock = Date.now, defaultTtlMs = 5000, host = '127.0.0.1' } = {}) {
  const authority = createPartitionLeaseAuthority({ clock, defaultTtlMs });
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, schema: PARTITION_LEASE_SCHEMA });
      if (req.method === 'GET' && req.url === '/verify') return send(200, authority.verify());
      if (req.method === 'GET' && req.url === '/events') return send(200, { events: authority.events() });
      if (req.method !== 'POST') return send(405, { error: 'METHOD_NOT_ALLOWED' });
      const body = await readBody(req);
      if (req.url === '/acquire') return send(200, authority.acquire(body));
      if (req.url === '/renew') return send(200, authority.renew(body));
      if (req.url === '/release') return send(200, authority.release(body));
      if (req.url === '/settle') return send(200, authority.settle(body));
      if (req.url === '/state') {
        if (!label(body.tenant) || !label(body.work)) return send(400, { error: 'INVALID_LEASE_REQUEST' });
        return send(200, { lease: authority.view(authority.current(body.tenant, body.work)) });
      }
      return send(404, { error: 'NOT_FOUND' });
    } catch (error) {
      const status = error && error.status ? error.status : (error && /INVALID_/.test(error.message) ? 400 : 500);
      const detail = error && error.detail ? error.detail : { error: error && error.message ? error.message : 'AUTHORITY_ERROR' };
      send(status, detail);
    }
  });

  return {
    server,
    authority,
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
