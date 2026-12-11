// The credential store.
//
// A credential is a secret that has to be attached to an outbound request and
// must not appear anywhere else: not in the action manifest, not in the
// review hash a human approves, not in the audit entry, not in the receipt,
// and not in a log line. Every one of those is read by someone, copied by
// someone, and pasted into a ticket by someone.
//
// So the store keeps the secret sealed at rest and hands it out only to the
// one caller that is about to attach it to a request. The sealed form is
// AES-256-GCM under a key derived from the operator's key material and the
// credential's own identifier, so:
//
//   * the file on disk does not contain the plaintext, and cannot be read by
//     reading the file;
//   * a sealed credential cannot be moved to another identity by copying the
//     file, because the derivation binds it to the scope;
//   * the authentication tag means a tampered credential is refused rather
//     than decrypted into garbage.
//
// What this does not close: the store is a local file with a local key, so an
// attacker who has both the file and the key material has the credentials.
// Sealing at rest is worth doing and is not the same as a secrets manager.
// It is also not a defence against a compromised process, which can ask the
// store for the secret and receive it.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const CREDENTIAL_STORE_SCHEMA = 'eternyx-credential-store-v1';

const deny = code => { throw Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const headerName = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);
const sameScope = (a, b) => a.actor === b.actor && a.tenant === b.tenant;

// The key a credential is sealed under.
//
// It is derived from the operator's key material, the scope and the
// credential's own identifier. The identifier is part of the derivation on
// purpose: two credentials never share a key, so a sealed credential cannot
// be replayed under another name.
function deriveKey(key, scope, credentialId) {
  return createHmac('sha256', key).update('eternyx-credential-v1:' + scope.actor + ':' + scope.tenant + ':' + credentialId).digest();
}

function seal(key, scope, credentialId, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(key, scope, credentialId), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  };
}

function unseal(key, scope, credentialId, sealed) {
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(key, scope, credentialId), Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

// Open a credential store.
//
// The store is offline by construction: it is a file, a key and a scope. It
// is locked by default, because a store that answers by default is a store
// that hands out secrets to whoever asks.
export function openCredentialStore(path, { mode = 'locked', scope, key, clock = Date.now } = {}) {
  if (mode !== 'offline-rehearsal') deny('CREDENTIAL_STORE_LOCKED');
  if (typeof path !== 'string' || path.length === 0) deny('CREDENTIAL_STORE_INVALID_CONFIG');
  if (!scope || typeof scope.actor !== 'string' || typeof scope.tenant !== 'string') deny('CREDENTIAL_STORE_INVALID_CONFIG');
  if (!Buffer.isBuffer(key) || key.length < 32) deny('CREDENTIAL_STORE_INVALID_CONFIG');
  if (typeof clock !== 'function') deny('CREDENTIAL_STORE_INVALID_CONFIG');

  const owner = { actor: scope.actor, tenant: scope.tenant };
  const records = new Map();

  function load() {
    if (!existsSync(path)) return;
    let parsed;
    try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { deny('CREDENTIAL_STORE_CORRUPT'); }
    if (!parsed || parsed.schema !== CREDENTIAL_STORE_SCHEMA) deny('CREDENTIAL_STORE_CORRUPT');
    if (!sameScope(parsed.scope ?? {}, owner)) deny('CREDENTIAL_STORE_SCOPE_DENIED');
    records.clear();
    for (const entry of parsed.credentials ?? []) {
      if (!entry || !label(entry.credentialId) || !headerName(entry.name)) deny('CREDENTIAL_STORE_CORRUPT');
      records.set(entry.credentialId, { credentialId: entry.credentialId, name: entry.name, sealed: entry.sealed });
    }
  }

  function persist() {
    const body = {
      schema: CREDENTIAL_STORE_SCHEMA,
      scope: owner,
      credentials: [...records.values()].map(entry => ({
        credentialId: entry.credentialId,
        name: entry.name,
        sealed: entry.sealed
      }))
    };
    mkdirSync(dirname(path), { recursive: true });
    const temporary = path + '.tmp';
    writeFileSync(temporary, JSON.stringify(body, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
  }

  load();

  // Store a credential.
  //
  // The value is written straight into the sealed form. It is never returned,
  // never logged and never written anywhere in plaintext.
  function put({ credentialId, name, value }) {
    if (!label(credentialId) || !headerName(name)) deny('CREDENTIAL_STORE_INVALID_CREDENTIAL');
    if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > 4096) deny('CREDENTIAL_STORE_INVALID_CREDENTIAL');
    if (/[\r\n\0]/.test(value) || /[\r\n\0]/.test(name)) deny('CREDENTIAL_STORE_INVALID_CREDENTIAL');
    records.set(credentialId, { credentialId, name, sealed: seal(key, owner, credentialId, value) });
    persist();
    return { credentialId, name };
  }

  // Resolve a credential for use.
  //
  // The only caller of this is the surface that is about to attach the secret
  // to a request. The value crosses this boundary once and is not retained.
  function resolve({ credentialId }) {
    if (!label(credentialId)) return null;
    const record = records.get(credentialId);
    if (!record) return null;
    let value;
    try { value = unseal(key, owner, credentialId, record.sealed); } catch { return null; }
    return { name: record.name, value };
  }

  // The identifiers, and the header names. Never the values.
  function ids() {
    return [...records.values()].map(entry => ({ credentialId: entry.credentialId, name: entry.name }));
  }

  // Prove that every sealed credential still opens and still authenticates.
  function verify() {
    for (const entry of records.values()) {
      let value;
      try { value = unseal(key, owner, entry.credentialId, entry.sealed); } catch { return { valid: false, reason: 'SEAL_BROKEN', credentials: records.size }; }
      if (typeof value !== 'string' || value.length === 0) return { valid: false, reason: 'SEAL_EMPTY', credentials: records.size };
    }
    return { valid: true, reason: null, credentials: records.size };
  }

  function close() {
    records.clear();
  }

  return Object.freeze({ put, resolve, ids, verify, close, scope: Object.freeze({ ...owner }) });
}
