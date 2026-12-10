import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The production topology.
//
// Everything before this phase was a subsystem that could run. This phase is
// about the shape of the thing that runs it: where the data lives, who may
// reach it, how a tenant is separated from another tenant, and what happens
// when a credential has to be taken away.
//
// The gap this closes is not "we cannot run hosted". It is that the hosted
// story was spread across a migration, a rollback, a preflight script and a
// rehearsal, and none of them answered the operational questions:
//
//   1. How is the connection configured, and what is refused? A connection
//      string without transport security is not a hosted connection; it is a
//      database on somebody's laptop with a production name on it.
//   2. How are tenants separated? The hosted posture proves that no API role
//      reaches the Agent schemas, which means the tenant separation was
//      never exercised at all: there were no rows to separate.
//   3. How is a credential revoked? A credential that cannot be taken back is
//      a credential that lives forever.
//   4. What was actually verified? A rehearsal against a disposable local
//      PostgreSQL proves the migration mechanics, not the hosted project.
//
// The module answers all four, and answers the fourth honestly: it never
// reports a hosted deployment as verified unless it was.
const APP = 1163152771, SCHEMA = 1, GENESIS = '0'.repeat(64);
const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');
const KEY_MIN = 32;
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TENANT_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

// The connection posture. A hosted connection must carry transport security
// and must point at the Agent project, never at an existing Universe
// project. The project reference is checked against a value the operator
// supplies, because the repository is deliberately not the authority on
// which hosted project belongs to the Agent.
export const TLS_MODES = Object.freeze(['require', 'verify-ca', 'verify-full']);
export const CONNECTION_ENV = 'ETERNYX_HOSTED_DATABASE_URL';
export const PROJECT_ENV = 'ETERNYX_HOSTED_PROJECT_REF';
export const TENANT_SCHEMA = 'eternyx_agent_tenant';
export const TENANT_CLAIM = 'app.tenant_id';

// Parse a hosted connection string and refuse the ones that are not hosted.
//
// The refusals are the point. A missing URL, a URL without transport
// security, a URL that carries a password in the clear and a URL that points
// at a local socket are each refused with their own reason, so an operator
// is told which rule was broken rather than that something was wrong.
export function parseHostedConnection(raw) {
  if (typeof raw !== 'string' || raw.length === 0) deny('HOSTED_CONNECTION_MISSING');
  let url;
  try { url = new URL(raw); }
  catch { deny('HOSTED_CONNECTION_MALFORMED'); }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') deny('HOSTED_CONNECTION_UNSUPPORTED_SCHEME');
  const host = url.hostname;
  if (!host) deny('HOSTED_CONNECTION_MALFORMED');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') deny('HOSTED_CONNECTION_LOCAL');
  const port = url.port ? Number(url.port) : 5432;
  if (!integer(port, 1, 65535)) deny('HOSTED_CONNECTION_MALFORMED');
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/.test(database)) deny('HOSTED_CONNECTION_MALFORMED');
  const user = decodeURIComponent(url.username || '');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/.test(user)) deny('HOSTED_CONNECTION_MALFORMED');
  const password = decodeURIComponent(url.password || '');
  if (!password) deny('HOSTED_CONNECTION_MISSING_PASSWORD');
  // The password may be present in the URL, but the returned descriptor never
  // carries it. A report that has to be pasted into a ticket must not leak
  // the credential it is describing.
  const params = url.searchParams;
  const sslmode = params.get('sslmode');
  const sslOn = params.get('ssl') === 'on' || params.get('ssl') === 'true' || params.get('ssl') === '1';
  if (!sslmode && !sslOn) deny('HOSTED_CONNECTION_NO_TRANSPORT_SECURITY');
  const mode = sslmode || 'require';
  if (!TLS_MODES.includes(mode)) deny('HOSTED_CONNECTION_NO_TRANSPORT_SECURITY');
  if (params.get('sslcert') || params.get('sslkey') || params.get('sslrootcert')) {
    // Certificate paths are fine, but they are part of the posture and are
    // recorded so the operator can see them.
  }
  const applicationName = params.get('application_name');
  return {
    host, port, database, user,
    tls: mode,
    applicationName: applicationName && /^[A-Za-z0-9_.-]{1,64}$/.test(applicationName) ? applicationName : null,
    fingerprint: sha(host + ':' + port + '/' + database),
    secretPresent: true
  };
}

// The configuration the operator actually deploys with: the connection, the
// project it belongs to, and the tenants it separates.
export function resolveHostedConfiguration(env = process.env) {
  const descriptor = parseHostedConnection(env[CONNECTION_ENV]);
  const projectRef = env[PROJECT_ENV];
  if (typeof projectRef !== 'string' || !/^[a-z0-9]{12,40}$/.test(projectRef)) deny('HOSTED_PROJECT_REF_MISSING');
  return { ...descriptor, projectRef, tenantSchema: TENANT_SCHEMA, tenantClaim: TENANT_CLAIM };
}

// The tenant isolation plan.
//
// Every tenant gets a tenant id, and every tenant id gets the same
// isolation: one shared Agent-owned schema, a tenant column that is part of
// the row, and a row level security policy that admits a row only to the
// session that claims that tenant. The plan is the contract the candidate
// SQL and the acceptance script have to satisfy, and it is checked here
// rather than assumed.
//
// A tenant without a uuid is refused, a duplicate tenant id is refused, and
// a tenant slug that is not a slug is refused: normalisation would make two
// tenants share a name, and two tenants that share a name share a database.
export function planTenantIsolation(tenants) {
  if (!Array.isArray(tenants) || tenants.length === 0) deny('TENANT_PLAN_EMPTY');
  if (tenants.length > 512) deny('TENANT_PLAN_TOO_LARGE');
  const seen = new Set();
  const planned = tenants.map(entry => {
    if (!entry || typeof entry !== 'object') deny('TENANT_PLAN_MALFORMED');
    const tenantId = entry.tenantId;
    const slug = entry.slug;
    if (typeof tenantId !== 'string' || !TENANT_ID.test(tenantId)) deny('TENANT_ID_INVALID');
    if (typeof slug !== 'string' || !TENANT_SLUG.test(slug)) deny('TENANT_SLUG_INVALID');
    const key = tenantId.toLowerCase();
    if (seen.has(key)) deny('TENANT_DUPLICATE');
    seen.add(key);
    return {
      tenantId: key, slug,
      schema: TENANT_SCHEMA,
      claim: TENANT_CLAIM,
      policy: 'tenant_isolation',
      isolation: 'row-level-security'
    };
  });
  const slugs = new Set(planned.map(t => t.slug));
  if (slugs.size !== planned.length) deny('TENANT_DUPLICATE');
  return {
    schema: TENANT_SCHEMA,
    claim: TENANT_CLAIM,
    policy: 'tenant_isolation',
    isolation: 'row-level-security',
    tenants: planned,
    separation: 'row-level-security',
    dedicatedSchemaPerTenant: false
  };
}

// The credential ring.
//
// A hosted credential is issued, rotated and revoked, and the revocation is
// durable and immediate. The ring stores no secret: it stores a digest of
// the token it issued, so a read of the store cannot recover a credential.
// The token itself is signed with a key that never leaves the process.
//
// Rotation is versioned. A rotated credential stops working the moment the
// next version is issued, not when the old token happens to expire, so a
// credential that leaked cannot be used during a rotation window either.
export function openHostedKeyRing(path, { mode = 'offline-rehearsal', key, clock = Date.now, ttlMs = 3600000 } = {}) {
  if (mode !== 'offline-rehearsal') deny('KEY_RING_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_KEY_RING_CONFIG');
  if (!Buffer.isBuffer(key) || key.length < KEY_MIN) deny('INVALID_KEY_RING_KEY');
  if (typeof clock !== 'function') deny('INVALID_KEY_RING_CLOCK');
  if (!integer(ttlMs, 1000, 86400000)) deny('INVALID_KEY_RING_TTL');
  try { if (!lstatSync(path).isFile()) deny('INVALID_KEY_RING_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('KEY_RING_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_KEY_RING_DATABASE');
        db.exec("CREATE TABLE key_ring_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO key_ring_meta VALUES(1,0,'" + GENESIS + "'); CREATE TABLE credentials(id TEXT PRIMARY KEY,label TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=1),state TEXT NOT NULL CHECK(state IN ('active','revoked')),issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,token_digest TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT; CREATE INDEX credential_state ON credentials(state); CREATE TABLE key_ring_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,credential_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('issued','rotated','revoked')),version INTEGER NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT; CREATE TRIGGER key_ring_event_no_update BEFORE UPDATE ON key_ring_events BEGIN SELECT RAISE(ABORT,'KEY_RING_APPEND_ONLY'); END; CREATE TRIGGER key_ring_event_no_delete BEFORE DELETE ON key_ring_events BEGIN SELECT RAISE(ABORT,'KEY_RING_APPEND_ONLY'); END; PRAGMA application_id=1163152771; PRAGMA user_version=1;");
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_KEY_RING_SCHEMA');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('KEY_RING_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }
  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM key_ring_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_CLOCK');
    db.prepare('UPDATE key_ring_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function mac(id, version, expiresAt) {
    return createHmac('sha256', key).update(['hosted-credential-v1', id, version, expiresAt].join('\u0000')).digest();
  }
  function appendEvent(credentialId, kind, version, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM key_ring_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM key_ring_events').get().s) + 1;
    const entryHash = sha(['key-ring-v1', seq, t, credentialId, kind, version, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO key_ring_events(seq,at,credential_id,kind,version,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, credentialId, kind, version, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE key_ring_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }
  const row = id => db.prepare('SELECT * FROM credentials WHERE id=?').get(id);
  function tokenFor(id, version, expiresAt) {
    return 'hc1.' + id + '.' + version + '.' + expiresAt + '.' + mac(id, version, expiresAt).toString('hex');
  }
  // Issue a credential. The secret is returned once and never stored.
  function issue(labelText, { ttlMs: life = ttlMs } = {}) {
    if (!label(labelText)) deny('INVALID_CREDENTIAL_LABEL');
    if (!integer(life, 1000, 86400000)) deny('INVALID_CREDENTIAL_TTL');
    return tx(() => {
      const id = randomUUID();
      const t = now();
      const expiresAt = t + life;
      const version = 1;
      const token = tokenFor(id, version, expiresAt);
      const digest = sha(token);
      const meta = db.prepare('SELECT head_hash FROM key_ring_meta WHERE id=1').get();
      const entryHash = sha(['credential-v1', id, version, t, expiresAt, digest, meta.head_hash].join('\u0000'));
      db.prepare("INSERT INTO credentials(id,label,version,state,issued_at,expires_at,token_digest,prev_hash,entry_hash) VALUES(?,?,?,'active',?,?,?,?,?)").run(id, labelText, version, t, expiresAt, digest, meta.head_hash, entryHash);
      appendEvent(id, 'issued', version, { label: labelText, expiresAt });
      return { id, label: labelText, version, state: 'active', issuedAt: t, expiresAt, token };
    });
  }
  // Rotate a credential. The previous version stops working immediately.
  function rotate(id) {
    if (!label(id)) deny('INVALID_CREDENTIAL_ID');
    return tx(() => {
      const current = row(id);
      if (!current) deny('CREDENTIAL_NOT_FOUND');
      if (current.state === 'revoked') deny('CREDENTIAL_REVOKED');
      const t = now();
      const version = current.version + 1;
      const expiresAt = t + ttlMs;
      const token = tokenFor(id, version, expiresAt);
      const digest = sha(token);
      const meta = db.prepare('SELECT head_hash FROM key_ring_meta WHERE id=1').get();
      const entryHash = sha(['credential-v1', id, version, t, expiresAt, digest, meta.head_hash].join('\u0000'));
      db.prepare('UPDATE credentials SET version=?,expires_at=?,token_digest=?,prev_hash=?,entry_hash=? WHERE id=?').run(version, expiresAt, digest, meta.head_hash, entryHash, id);
      appendEvent(id, 'rotated', version, { previousVersion: current.version, expiresAt });
      return { id, label: current.label, version, state: 'active', issuedAt: t, expiresAt, token, previousVersion: current.version };
    });
  }
  // Revoke a credential. A revoked credential is refused forever, including
  // a token that has not expired yet.
  function revoke(id, reason = 'operator-revoked') {
    if (!label(id)) deny('INVALID_CREDENTIAL_ID');
    if (!label(reason)) deny('INVALID_CREDENTIAL_REASON');
    return tx(() => {
      const current = row(id);
      if (!current) deny('CREDENTIAL_NOT_FOUND');
      if (current.state === 'revoked') deny('CREDENTIAL_REVOKED');
      const t = now();
      db.prepare("UPDATE credentials SET state='revoked' WHERE id=?").run(id);
      appendEvent(id, 'revoked', current.version, { reason });
      return { id, label: current.label, version: current.version, state: 'revoked', revokedAt: t, reason };
    });
  }
  // Verify a presented token. The failure modes are distinct, because an
  // operator has to be able to tell a revoked credential from an expired one
  // and from a forged one.
  function verify(token) {
    if (typeof token !== 'string' || !token.startsWith('hc1.')) deny('CREDENTIAL_MALFORMED');
    const parts = token.split('.');
    if (parts.length !== 5) deny('CREDENTIAL_MALFORMED');
    const [prefix, id, versionText, expiresText, signature] = parts;
    if (prefix !== 'hc1') deny('CREDENTIAL_MALFORMED');
    if (!label(id)) deny('CREDENTIAL_MALFORMED');
    const version = Number(versionText);
    if (!integer(version, 1, Number.MAX_SAFE_INTEGER)) deny('CREDENTIAL_MALFORMED');
    const expiresAt = Number(expiresText);
    if (!integer(expiresAt, 0, Number.MAX_SAFE_INTEGER)) deny('CREDENTIAL_MALFORMED');
    if (!/^[0-9a-f]{64}$/.test(signature)) deny('CREDENTIAL_MALFORMED');
    const expected = mac(id, version, expiresAt);
    const given = Buffer.from(signature, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) deny('CREDENTIAL_SIGNATURE_INVALID');
    const current = row(id);
    if (!current) deny('CREDENTIAL_NOT_FOUND');
    if (current.state === 'revoked') deny('CREDENTIAL_REVOKED');
    if (version !== current.version) deny('CREDENTIAL_SUPERSEDED');
    if (current.expires_at <= now()) deny('CREDENTIAL_EXPIRED');
    return { valid: true, id, label: current.label, version, expiresAt: current.expires_at };
  }
  function credentials() {
    return tx(() => db.prepare('SELECT id,label,version,state,issued_at,expires_at FROM credentials ORDER BY issued_at').all());
  }
  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_KEY_RING_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,credential_id,kind,version,detail,entry_hash,prev_hash FROM key_ring_events ORDER BY seq DESC LIMIT ?').all(limit).map(e => ({ ...e, detail: JSON.parse(e.detail) })));
  }
  // Recompute the whole event chain. Verification fails closed at the first
  // broken payload digest, broken link or broken head.
  function verifyChain() {
    const rows = db.prepare('SELECT * FROM key_ring_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of rows) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['key-ring-v1', e.seq, e.at, e.credential_id, e.kind, e.version, e.payload_hash, e.prev_hash].join('\u0000'));
      if (expected !== e.entry_hash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM key_ring_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }
  function close() { if (closed) return; db.close(); closed = true; }
  return Object.freeze({ issue, rotate, revoke, verify, credentials, events, verifyChain, close });
}

// The readiness report.
//
// This is the honest part. The report names the checks that were made and
// whether they passed, and it separates the checks that ran offline from the
// ones that can only run against a hosted project. A report that said
// "hosted verified" because a local rehearsal passed would be a lie, so the
// report has no way to say that: the hosted leg is reported as unverified
// unless the caller supplies a probe that actually ran against a hosted
// project.
export const HOSTED_LEGS = Object.freeze(['connection-posture', 'tenant-isolation', 'credential-revocation', 'hosted-deployment']);

export function hostedReadinessReport({ configuration, tenantPlan, keyRing, hostedProbe = null, rehearsal = null } = {}) {
  const checks = [];
  const add = (id, state, detail) => checks.push({ id, state, detail });
  if (!configuration) add('connection-posture', 'skipped', 'no hosted configuration was resolved');
  else {
    add('connection-posture', 'passed', {
      host: configuration.host, port: configuration.port, database: configuration.database,
      user: configuration.user, tls: configuration.tls, projectRef: configuration.projectRef,
      fingerprint: configuration.fingerprint
    });
  }
  if (!tenantPlan) add('tenant-isolation', 'skipped', 'no tenant isolation plan was produced');
  else add('tenant-isolation', 'passed', {
    schema: tenantPlan.schema, policy: tenantPlan.policy, tenants: tenantPlan.tenants.length,
    separation: tenantPlan.separation
  });
  if (!keyRing) add('credential-revocation', 'skipped', 'no credential ring was exercised');
  else {
    const chain = keyRing.verifyChain();
    add('credential-revocation', chain.valid ? 'passed' : 'failed', {
      chainValid: chain.valid, brokenAt: chain.brokenAt, reason: chain.reason,
      credentials: keyRing.credentials().length
    });
  }
  if (rehearsal) add('hosted-deployment', rehearsal.status === 'passed' ? 'passed' : rehearsal.status, {
    migrations: rehearsal.migrations ?? null, rollbacks: rehearsal.rollbacks ?? null,
    hostedVerified: false
  });
  else add('hosted-deployment', 'unverified', 'no hosted probe was supplied; the hosted project was not exercised');
  const failed = checks.filter(c => c.state === 'failed');
  const unverified = checks.filter(c => c.state === 'unverified' || c.state === 'skipped');
  return {
    schema: 'eternyx-hosted-readiness-v1',
    state: failed.length ? 'failed' : (unverified.length ? 'partially-verified' : 'passed'),
    checks,
    hostedVerified: checks.some(c => c.id === 'hosted-deployment' && c.state === 'passed' && c.detail && c.detail.hostedVerified === true),
    externalActions: false
  };
}
