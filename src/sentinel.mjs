import { randomUUID, createHash } from 'node:crypto';

// In-process authority for trusted local callers only. Actor/tenant labels are
// NOT authenticated identities. Never expose approve() to an untrusted client.
const exact = (v, keys) => v !== null && typeof v === 'object' &&
  Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const scope = v => exact(v,['actor','tenant','resource']) &&
  label(v.actor) && label(v.tenant) && v.resource === 'local-compute';
const same = (a,b) => a.actor === b.actor && a.tenant === b.tenant && a.resource === b.resource;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny = code => { throw new Error(code); };
const allowed = Object.freeze(['math.sum','text.stats','math.summary','text.find','data.columnTotals']);

export function createSentinel({clock = Date.now} = {}) {
  const grants = new Map();
  function now() {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0) deny('INVALID_CLOCK');
    return value;
  }
  function checkMission(m) {
    if (!m || !Array.isArray(m.tasks) || m.tasks.length < 1 || m.tasks.length > 8 ||
        !m.tasks.every(t => t && allowed.includes(t.tool))) deny('SENTINEL_TOOL_DENIED');
  }
  function approve(context, mission, ttlMs = 60000) {
    if (!scope(context)) deny('INVALID_SCOPE');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) deny('INVALID_TTL');
    checkMission(mission);
    const issuedAt = now();
    for (const [key,g] of grants) if (g.expiresAt <= issuedAt) grants.delete(key);
    if (grants.size >= 256) deny('GRANT_CAPACITY');
    const expiresAt = issuedAt + ttlMs;
    if (!Number.isSafeInteger(expiresAt)) deny('INVALID_CLOCK');
    const grantId = randomUUID();
    grants.set(grantId,{context:structuredClone(context),missionHash:hash(mission),issuedAt,expiresAt,state:'active'});
    return Object.freeze({grantId,expiresAt});
  }
  function lookup(context, grantId) {
    if (!scope(context)) deny('INVALID_SCOPE');
    if (typeof grantId !== 'string' || grantId.length !== 36) deny('GRANT_DENIED');
    const g = grants.get(grantId);
    if (!g || !same(g.context,context)) deny('GRANT_DENIED');
    const time = now();
    if (time < g.issuedAt || time >= g.expiresAt) deny('GRANT_EXPIRED');
    if (g.state !== 'active') deny('GRANT_INACTIVE');
    return g;
  }
  function consume(context, grantId, mission) {
    const g = lookup(context,grantId);
    checkMission(mission);
    if (g.missionHash !== hash(mission)) deny('MISSION_MISMATCH');
    // Synchronous claim before any execution: a failed task also consumes it.
    g.state = 'consumed';
    return Object.freeze({grantId,missionHash:g.missionHash,resource:g.context.resource});
  }
  function revoke(context, grantId) {
    const g = lookup(context,grantId);
    g.state = 'revoked';
  }
  return Object.freeze({approve,consume,revoke});
}
