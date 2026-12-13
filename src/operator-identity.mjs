import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// The operator identity.
//
// Every surface in this repository that a person has to touch eventually
// asks the same question: is this the operator? The answer so far has been a
// single shared secret held in memory, compared in constant time, and
// nowhere else. That is a real capability check and it is not an identity:
// the secret is not attributable to a person, it cannot be rotated without
// tearing the surface open, and it cannot be revoked at all — a leaked
// operator key stays usable until the process stops.
//
// This module is the identity that closes those three gaps.
//
//   * An identity is issued, and only a digest of the token is stored, so a
//     read of the store cannot recover the credential.
//   * Rotation is versioned and immediate. The previous version stops
//     working the moment the next one is issued, not when the old token
//     happens to expire, so a token that leaked cannot be used during a
//     rotation window either.
//   * Revocation is durable and immediate. A revoked identity is refused
//     forever, including a token that has not expired yet, and the refusal
//     survives a restart because the revocation is in the store and not in
//     the memory of a process.
//
// The failure modes are distinct, because an operator has to be able to tell
// a forged token from a superseded one, an expired one, a revoked one and an
// unknown one. A system that answers "no" to all of them teaches the operator
// nothing and is easy to misread as a typo.
//
// The issue, rotation and revocation history is hash-chained, so the record of
// who did what is tamper-evident in the same way the audit chain is.
//
// What this does not close: an identity still proves that a holder of a
// secret decided, and not who they were — there is no per-person
// authentication here, no second factor and no attestation by anything
// outside this process. Rotation is immediate because the store says so and
// not because a network told it to, so a compromise of the store's key
// material is not detected by this mechanism. Revocation is only as fast as
// the store, so an identity that is revoked here may still be accepted
// anywhere else that was given the same token. The token is a bearer
// secret, so it must not travel over a channel it can be read from.
export const OPERATOR_IDENTITY_SCHEMA = 'eternyx-operator-identity-v1';

const APP = 1163152781, SCHEMA = 1, GENESIS = '0'.repeat(64), KEY_MIN = 32;

const deny = code => { throw new Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');

// Open the identity store.
//
// The store is offline by construction: a file, a key and a scope. It is
// locked by default, because an identity store that answers by default is an
// identity store that hands out capabilities to whoever asks.
export function openOperatorIdentity(path, { mode = 'locked', scope, key, clock = Date.now, ttlMs = 3600000 } = {}) {
  if (mode !== 'local-rehearsal') deny('OPERATOR_IDENTITY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_OPERATOR_IDENTITY_CONFIG');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('INVALID_OPERATOR_IDENTITY_CONFIG');
  if (!Buffer.isBuffer(key) || key.length < KEY_MIN) deny('INVALID_OPERATOR_IDENTITY_KEY');
  if (typeof clock !== 'function') deny('INVALID_OPERATOR_IDENTITY_CLOCK');
  if (!integer(ttlMs, 1000, 86400000)) deny('INVALID_OPERATOR_IDENTITY_TTL');
  try { if (!lstatSync(path).isFile()) deny('INVALID_OPERATOR_IDENTITY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('OPERATOR_IDENTITY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_OPERATOR_IDENTITY_DATABASE');
        db.exec("CREATE TABLE operator_identity_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO operator_identity_meta VALUES(1,'" + JSON.stringify({ actor: scope.actor, tenant: scope.tenant }) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE operator_identities(id TEXT PRIMARY KEY,label TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=1),state TEXT NOT NULL CHECK(state IN ('active','revoked')),issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,token_digest TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE INDEX operator_identity_state ON operator_identities(state);" +
          "CREATE TABLE operator_identity_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,identity_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('issued','rotated','revoked')),version INTEGER NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER operator_identity_event_no_update BEFORE UPDATE ON operator_identity_events BEGIN SELECT RAISE(ABORT,'OPERATOR_IDENTITY_APPEND_ONLY'); END;" +
          "CREATE TRIGGER operator_identity_event_no_delete BEFORE DELETE ON operator_identity_events BEGIN SELECT RAISE(ABORT,'OPERATOR_IDENTITY_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_OPERATOR_IDENTITY_SCHEMA');
      const meta = db.prepare('SELECT scope FROM operator_identity_meta WHERE id=1').get();
      const owner = JSON.stringify({ actor: scope.actor, tenant: scope.tenant });
      if (!meta || meta.scope !== owner) deny('OPERATOR_IDENTITY_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('OPERATOR_IDENTITY_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM operator_identity_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_OPERATOR_IDENTITY_CLOCK');
    db.prepare('UPDATE operator_identity_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  // The token is signed, so a forged token fails the signature check before
  // it can be looked up, and the lookup itself reveals nothing about which
  // identities exist.
  function mac(id, version, expiresAt) {
    return createHmac('sha256', key).update(['operator-identity-v1', id, version, expiresAt].join('\u0000')).digest();
  }
  function tokenFor(id, version, expiresAt) {
    return 'oi1.' + id + '.' + version + '.' + expiresAt + '.' + mac(id, version, expiresAt).toString('hex');
  }

  function appendEvent(identityId, kind, version, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM operator_identity_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM operator_identity_events').get().s) + 1;
    const entryHash = sha(['operator-identity-events-v1', seq, t, identityId, kind, version, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO operator_identity_events(seq,at,identity_id,kind,version,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(seq, t, identityId, kind, version, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE operator_identity_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  const row = id => db.prepare('SELECT * FROM operator_identities WHERE id=?').get(id);

  // Issue an identity. The token is returned once and never stored: only its
  // digest is, so a read of the file cannot recover the credential.
  function issue(labelText, { ttlMs: life = ttlMs } = {}) {
    if (!label(labelText)) deny('INVALID_OPERATOR_IDENTITY_LABEL');
    if (!integer(life, 1000, 86400000)) deny('INVALID_OPERATOR_IDENTITY_TTL');
    return tx(() => {
      const id = randomUUID();
      const t = now();
      const expiresAt = t + life;
      const version = 1;
      const token = tokenFor(id, version, expiresAt);
      const digest = sha(token);
      const meta = db.prepare('SELECT head_hash FROM operator_identity_meta WHERE id=1').get();
      const entryHash = sha(['operator-identity-v1', id, version, t, expiresAt, digest, meta.head_hash].join('\u0000'));
      db.prepare("INSERT INTO operator_identities(id,label,version,state,issued_at,expires_at,token_digest,prev_hash,entry_hash) VALUES(?,?,?,'active',?,?,?,?,?)")
        .run(id, labelText, version, t, expiresAt, digest, meta.head_hash, entryHash);
      appendEvent(id, 'issued', version, { label: labelText, expiresAt });
      return { id, label: labelText, version, state: 'active', issuedAt: t, expiresAt, token };
    });
  }

  // Rotate an identity. The previous version stops working immediately.
  function rotate(id) {
    if (!label(id)) deny('INVALID_OPERATOR_IDENTITY_ID');
    return tx(() => {
      const current = row(id);
      if (!current) deny('OPERATOR_IDENTITY_NOT_FOUND');
      if (current.state === 'revoked') deny('OPERATOR_IDENTITY_REVOKED');
      const t = now();
      const version = current.version + 1;
      const expiresAt = t + ttlMs;
      const token = tokenFor(id, version, expiresAt);
      const digest = sha(token);
      const meta = db.prepare('SELECT head_hash FROM operator_identity_meta WHERE id=1').get();
      const entryHash = sha(['operator-identity-v1', id, version, t, expiresAt, digest, meta.head_hash].join('\u0000'));
      db.prepare('UPDATE operator_identities SET version=?,expires_at=?,token_digest=?,prev_hash=?,entry_hash=? WHERE id=?')
        .run(version, expiresAt, digest, meta.head_hash, entryHash, id);
      appendEvent(id, 'rotated', version, { previousVersion: current.version, expiresAt });
      return { id, label: current.label, version, state: 'active', issuedAt: t, expiresAt, token, previousVersion: current.version };
    });
  }

  // Revoke an identity. A revoked identity is refused forever, including a
  // token that has not expired yet.
  function revoke(id, reason = 'operator-revoked') {
    if (!label(id)) deny('INVALID_OPERATOR_IDENTITY_ID');
    if (!label(reason)) deny('INVALID_OPERATOR_IDENTITY_REASON');
    return tx(() => {
      const current = row(id);
      if (!current) deny('OPERATOR_IDENTITY_NOT_FOUND');
      if (current.state === 'revoked') deny('OPERATOR_IDENTITY_REVOKED');
      const t = now();
      db.prepare("UPDATE operator_identities SET state='revoked' WHERE id=?").run(id);
      appendEvent(id, 'revoked', current.version, { reason });
      return { id, label: current.label, version: current.version, state: 'revoked', revokedAt: t, reason };
    });
  }

  // Verify a presented token.
  //
  // The signature is checked before the store is consulted, so a forged
  // token is refused without revealing whether the identity it names exists.
  function verify(token) {
    if (typeof token !== 'string' || !token.startsWith('oi1.')) deny('OPERATOR_IDENTITY_MALFORMED');
    const parts = token.split('.');
    if (parts.length !== 5) deny('OPERATOR_IDENTITY_MALFORMED');
    const [prefix, id, versionText, expiresText, signature] = parts;
    if (prefix !== 'oi1') deny('OPERATOR_IDENTITY_MALFORMED');
    if (!label(id)) deny('OPERATOR_IDENTITY_MALFORMED');
    const version = Number(versionText);
    if (!integer(version, 1, Number.MAX_SAFE_INTEGER)) deny('OPERATOR_IDENTITY_MALFORMED');
    const expiresAt = Number(expiresText);
    if (!integer(expiresAt, 0, Number.MAX_SAFE_INTEGER)) deny('OPERATOR_IDENTITY_MALFORMED');
    if (!/^[0-9a-f]{64}$/.test(signature)) deny('OPERATOR_IDENTITY_MALFORMED');
    const expected = mac(id, version, expiresAt);
    const given = Buffer.from(signature, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) deny('OPERATOR_IDENTITY_SIGNATURE_INVALID');
    const current = row(id);
    if (!current) deny('OPERATOR_IDENTITY_NOT_FOUND');
    if (current.state === 'revoked') deny('OPERATOR_IDENTITY_REVOKED');
    if (version !== current.version) deny('OPERATOR_IDENTITY_SUPERSEDED');
    if (current.expires_at <= now()) deny('OPERATOR_IDENTITY_EXPIRED');
    return { valid: true, id, label: current.label, version, expiresAt: current.expires_at };
  }

  function identities() {
    return tx(() => db.prepare('SELECT id,label,version,state,issued_at,expires_at FROM operator_identities ORDER BY issued_at').all());
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_OPERATOR_IDENTITY_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,identity_id,kind,version,detail,entry_hash,prev_hash FROM operator_identity_events ORDER BY seq DESC LIMIT ?')
      .all(limit).map(e => ({ ...e, detail: JSON.parse(e.detail) })));
  }

  // Recompute the whole event chain. Verification fails closed at the first
  // broken payload digest, broken link or broken head.
  function verifyChain() {
    const rows = db.prepare('SELECT * FROM operator_identity_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of rows) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['operator-identity-events-v1', e.seq, e.at, e.identity_id, e.kind, e.version, e.payload_hash, e.prev_hash].join('\u0000'));
      if (e.entry_hash !== expected) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM operator_identity_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  // What was actually exercised, stated plainly.
  function evidence() {
    const rows = db.prepare('SELECT state,count(*) AS n FROM operator_identities GROUP BY state').all();
    return {
      schema: OPERATOR_IDENTITY_SCHEMA,
      identities: rows.reduce((n, r) => n + r.n, 0),
      byState: Object.fromEntries(rows.map(r => [r.state, r.n])),
      authenticatedPerson: false,
      externalRevocationChecked: false,
      modelCalls: 0,
      externalActions: false
    };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ issue, rotate, revoke, verify, identities, events, verifyChain, evidence, close });
}
