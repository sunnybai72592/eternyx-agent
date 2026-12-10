import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

// The capability promotion registry.
//
// The intelligence kernel carries a fixed catalogue of capabilities, and six
// of them are `locked`: `connect.remote`, `compute.remote`,
// `automation.scheduler`, `engineering.execute`, `perception.semantic` and
// `evolution.promote`. That word has been doing a lot of work. Until now it
// meant "there is no code path here", which is a code change and nothing
// else. It could not mean "there is a code path here, it has never been
// reviewed, and here is the review record that would unlock it", because
// nothing recorded such a review.
//
// So the wall was binary in the wrong direction. A capability was either
// open or absent, and the only honest way to open one was to edit the
// source. An operator with a reviewed case for `perception.semantic` had
// exactly one option: a pull request that touches the catalogue, and nothing
// in the repository recorded why.
//
// This registry makes `locked` a *state* rather than an absence. A
// capability can be promoted out of it, and the promotion is:
//
//   propose -> evidence -> gate -> review -> activate
//
// with the same properties the policy artifact registry already has, and
// deliberately the same shape so that there is one promotion concept in the
// codebase rather than two:
//
//   1. Nothing promotes itself. Activation requires the exact typed
//      confirmation over the promotion's own manifest hash.
//   2. A promotion is evidence-bound. A capability may only be promoted if
//      it has passed a review, and the evidence names the review, its
//      digest and the checks it ran.
//   3. A promotion may never widen the blast radius. The gates here are
//      written so that the system refuses the promotions that would let a
//      capability act outside its declared bounds: a remote capability may
//      not be promoted without an explicit egress review, and no capability
//      may be promoted to `unbounded`.
//   4. Every promotion stays. Activating a new version supersedes the old
//      one, and a demotion is itself a recorded activation.
//
// The registry does not execute anything. It records which capabilities are
// permitted to be used and under what bounds. The kernel consults it; the
// registry never calls the kernel.
const APP = 1163152769, SCHEMA = 1, TTL = 300000, MAX_VERSIONS = 256;
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');
const GENESIS = '0'.repeat(64);

// The capabilities this registry may speak about. A capability that is not
// named here cannot be promoted, so a caller cannot invent a namespace.
export const CAPABILITIES = Object.freeze([
  'connect.remote',
  'compute.remote',
  'automation.scheduler',
  'engineering.execute',
  'perception.semantic',
  'evolution.promote'
]);

// The levels a capability may be promoted to, in increasing order of reach.
// `local-reviewed` is the level the kernel already uses for the capabilities
// that shipped open. `remote-reviewed` additionally allows egress.
export const LEVELS = Object.freeze(['local-reviewed', 'remote-reviewed']);

// A capability that reaches outside the local host needs an egress review
// and a bounded budget. Both are part of the promotion, not of the runtime,
// so the bound is visible before the capability is ever used.
function egressGate(candidate) {
  const p = candidate.payload;
  if (candidate.level !== 'remote-reviewed') {
    if (p.egressAllowed === true || p.dailyBudgetMicroUsd > 0) return { gate: 'egress-scope-gate', passed: false, reason: 'REMOTE_BOUND_ON_LOCAL_PROMOTION' };
    return { gate: 'egress-scope-gate', passed: true, reason: null };
  }
  if (p.egressAllowed !== true) return { gate: 'egress-scope-gate', passed: false, reason: 'EGRESS_REVIEW_MISSING' };
  if (p.egressReviewId === null || !label(p.egressReviewId)) return { gate: 'egress-scope-gate', passed: false, reason: 'EGRESS_REVIEW_MISSING' };
  if (!integer(p.dailyBudgetMicroUsd, 1, 1000000000)) return { gate: 'egress-scope-gate', passed: false, reason: 'REMOTE_BUDGET_MISSING' };
  return { gate: 'egress-scope-gate', passed: true, reason: null };
}

// The evidence gate. A capability may only be promoted when the review it
// names actually happened, the checks it names all passed, and the review
// digest is present. A promotion with no review is refused by the system
// itself, before anyone is asked to approve it.
function evidenceGate(candidate) {
  const e = candidate.evidence;
  if (!exact(e, ['reviewId', 'reviewDigest', 'checks'])) deny('INVALID_CAPABILITY_EVIDENCE');
  if (!label(e.reviewId)) deny('INVALID_CAPABILITY_EVIDENCE');
  if (!/^[a-f0-9]{64}$/.test(e.reviewDigest)) deny('INVALID_CAPABILITY_EVIDENCE');
  if (!Array.isArray(e.checks) || e.checks.length < 1 || e.checks.length > 32) deny('INVALID_CAPABILITY_EVIDENCE');
  const seen = new Set();
  for (const c of e.checks) {
    if (!exact(c, ['id', 'passed'])) deny('INVALID_CAPABILITY_EVIDENCE');
    if (!label(c.id)) deny('INVALID_CAPABILITY_EVIDENCE');
    if (typeof c.passed !== 'boolean') deny('INVALID_CAPABILITY_EVIDENCE');
    if (seen.has(c.id)) deny('INVALID_CAPABILITY_EVIDENCE');
    seen.add(c.id);
  }
  const failed = e.checks.filter(c => !c.passed);
  if (failed.length > 0) return { gate: 'review-evidence-gate', passed: false, reason: 'REVIEW_CHECK_FAILED', failed: failed.map(c => c.id) };
  return { gate: 'review-evidence-gate', passed: true, reason: null };
}

function gateFor(candidate) {
  const evidence = evidenceGate(candidate);
  if (!evidence.passed) return evidence;
  return egressGate(candidate);
}

function normalizePayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) deny('INVALID_CAPABILITY_PAYLOAD');
  let copy;
  try { copy = structuredClone(payload); } catch { deny('INVALID_CAPABILITY_PAYLOAD'); }
  const encoded = JSON.stringify(copy);
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 65536) deny('INVALID_CAPABILITY_PAYLOAD');
  if (!same(copy, JSON.parse(encoded))) deny('INVALID_CAPABILITY_PAYLOAD');
  return copy;
}

// The payload shape is fixed so that the bounds of a capability are readable
// without parsing prose. `egressAllowed` and `dailyBudgetMicroUsd` are the
// two fields that decide how far a capability may reach.
function normalizeCapabilityPayload(payload) {
  const p = normalizePayload(payload);
  if (!exact(p, ['egressAllowed', 'egressReviewId', 'dailyBudgetMicroUsd', 'allowedOperations', 'maxOperationsPerCycle'])) deny('INVALID_CAPABILITY_PAYLOAD');
  if (typeof p.egressAllowed !== 'boolean') deny('INVALID_CAPABILITY_PAYLOAD');
  if (p.egressReviewId !== null && !label(p.egressReviewId)) deny('INVALID_CAPABILITY_PAYLOAD');
  if (!integer(p.dailyBudgetMicroUsd, 0, 1000000000)) deny('INVALID_CAPABILITY_PAYLOAD');
  if (!Array.isArray(p.allowedOperations) || p.allowedOperations.length < 1 || p.allowedOperations.length > 32) deny('INVALID_CAPABILITY_PAYLOAD');
  if (!p.allowedOperations.every(o => label(o))) deny('INVALID_CAPABILITY_PAYLOAD');
  if (new Set(p.allowedOperations).size !== p.allowedOperations.length) deny('INVALID_CAPABILITY_PAYLOAD');
  if (!integer(p.maxOperationsPerCycle, 1, 100000)) deny('INVALID_CAPABILITY_PAYLOAD');
  return { ...p, allowedOperations: [...p.allowedOperations].sort() };
}

// Apply the registry to a capability catalogue.
//
// The catalogue is the kernel's own read of what exists. The registry is the
// operator's read of what may be used. This function is the only place the
// two meet: a capability that is locked in the catalogue stays locked, and a
// capability that has an active promotion is reported at its promoted level.
//
// The result is a catalogue, not a permission. A promoted capability still
// passes through the kernel's own execution path, which authorizes each
// call separately. Promotion removes the *structural* block, not the
// per-call check.
export function applyPromotions(catalog, registry) {
  if (!Array.isArray(catalog) || catalog.length > 64) deny('INVALID_CAPABILITY_CATALOG');
  if (!registry || typeof registry.currentLevels !== 'function') deny('INVALID_CAPABILITY_REGISTRY');
  const levels = registry.currentLevels();
  return catalog.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !entry.mode) deny('INVALID_CAPABILITY_CATALOG');
    const promoted = levels[entry.id];
    if (promoted === undefined || promoted === 'locked') return { ...entry };
    return { ...entry, mode: promoted, promoted: true };
  });
}

export function openCapabilityRegistry(path, { mode = 'locked', scope, clock = Date.now } = {}) {
  if (mode !== 'offline-review') deny('CAPABILITY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_CAPABILITY_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_CAPABILITY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_CAPABILITY_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_CAPABILITY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('CAPABILITY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_CAPABILITY_DATABASE');
        db.exec("CREATE TABLE capability_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO capability_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE promotions(id TEXT PRIMARY KEY,capability TEXT NOT NULL,version INTEGER NOT NULL,level TEXT NOT NULL CHECK(level IN ('local-reviewed','remote-reviewed')),state TEXT NOT NULL CHECK(state IN ('candidate','active','superseded','expired','demoted')),manifest TEXT NOT NULL,review_hash TEXT NOT NULL,evidence TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,activated_at INTEGER,gate TEXT NOT NULL,gate_reason TEXT,UNIQUE(capability,version)) STRICT;" +
          "CREATE TABLE capability_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,promotion_id TEXT NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER capability_event_no_update BEFORE UPDATE ON capability_events BEGIN SELECT RAISE(ABORT,'CAPABILITY_APPEND_ONLY'); END;" +
          "CREATE TRIGGER capability_event_no_delete BEFORE DELETE ON capability_events BEGIN SELECT RAISE(ABORT,'CAPABILITY_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_CAPABILITY_SCHEMA');
      const m = db.prepare('SELECT scope FROM capability_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('CAPABILITY_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('CAPABILITY_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM capability_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_CAPABILITY_CLOCK');
    db.prepare('UPDATE capability_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(kind, promotionId, event, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM capability_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM capability_events').get().s) + 1;
    const entryHash = sha(['capability-v1', seq, t, kind, promotionId, event, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO capability_events(seq,at,kind,promotion_id,event,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, kind, promotionId, event, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE capability_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, event, entryHash };
  }
  function expire(t) {
    db.prepare("UPDATE promotions SET state='expired' WHERE state='candidate' AND expires_at<=?").run(t);
  }
  function view(row) {
    const manifest = JSON.parse(row.manifest);
    return {
      id: row.id,
      capability: row.capability,
      version: row.version,
      level: row.level,
      state: row.state,
      reviewHash: row.review_hash,
      payload: manifest.payload,
      evidence: JSON.parse(row.evidence),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      activatedAt: row.activated_at,
      gate: row.gate,
      gateReason: row.gate_reason
    };
  }
  function nextVersion(capability) {
    return db.prepare('SELECT coalesce(max(version),0) AS v FROM promotions WHERE capability=?').get(capability).v + 1;
  }

  // Propose a promotion. The candidate is evaluated against its gate
  // immediately, so a candidate that cannot pass is refused before anyone is
  // asked to review it.
  function propose(request) {
    if (!exact(request, ['capability', 'level', 'payload', 'evidence'])) deny('INVALID_CAPABILITY_REQUEST');
    if (!CAPABILITIES.includes(request.capability)) deny('UNKNOWN_CAPABILITY');
    if (!LEVELS.includes(request.level)) deny('INVALID_CAPABILITY_LEVEL');
    const payload = normalizeCapabilityPayload(request.payload);
    const candidate = { capability: request.capability, level: request.level, payload, evidence: request.evidence };
    const gate = gateFor(candidate);
    return tx(() => {
      const t = now();
      expire(t);
      if (db.prepare('SELECT count(*) AS n FROM promotions').get().n >= MAX_VERSIONS) deny('CAPABILITY_CAPACITY');
      const version = nextVersion(request.capability);
      const manifest = {
        schema: 'eternyx-capability-promotion-v1',
        scope: owner,
        capability: request.capability,
        level: request.level,
        version,
        payload,
        evidence: request.evidence,
        gate: gate.gate,
        externalActions: false
      };
      const reviewHash = hash(manifest);
      const id = randomUUID();
      db.prepare('INSERT INTO promotions(id,capability,version,level,state,manifest,review_hash,evidence,created_at,expires_at,activated_at,gate,gate_reason) VALUES(?,?,?,?,\'candidate\',?,?,?,?,?,NULL,?,?)')
        .run(id, request.capability, version, request.level, JSON.stringify(manifest), reviewHash, JSON.stringify(request.evidence), t, t + TTL, gate.gate, gate.reason ?? null);
      appendEvent(request.capability, id, 'proposed', { version, reviewHash, gate: gate.gate, gatePassed: gate.passed, gateReason: gate.reason ?? null });
      return { ...view(db.prepare('SELECT * FROM promotions WHERE id=?').get(id)), gatePassed: gate.passed };
    });
  }

  // Activate a promotion. This is the only path that changes what a
  // consumer sees, and it needs the exact typed confirmation over the
  // promotion's own manifest.
  function activate(request) {
    if (!exact(request, ['id', 'reviewHash', 'confirmation'])) deny('INVALID_CAPABILITY_APPROVAL');
    const candidateRow = db.prepare('SELECT * FROM promotions WHERE id=?').get(request.id);
    if (!candidateRow) deny('CAPABILITY_UNKNOWN_PROMOTION');
    if (candidateRow.state !== 'candidate') deny('CAPABILITY_INACTIVE');
    if (request.reviewHash !== candidateRow.review_hash || request.confirmation !== 'APPROVE ' + candidateRow.review_hash) deny('CAPABILITY_APPROVAL_REQUIRED');
    const manifest = JSON.parse(candidateRow.manifest);
    if (hash(manifest) !== candidateRow.review_hash) deny('CAPABILITY_INTEGRITY');
    const gate = gateFor({ capability: candidateRow.capability, level: candidateRow.level, payload: manifest.payload, evidence: JSON.parse(candidateRow.evidence) });
    if (!gate.passed) {
      tx(() => { appendEvent(candidateRow.capability, candidateRow.id, 'activation_refused', { version: candidateRow.version, gate: gate.gate, reason: gate.reason }); });
      deny('CAPABILITY_GATE_REFUSED');
    }
    return tx(() => {
      const t = now();
      expire(t);
      const row = db.prepare('SELECT * FROM promotions WHERE id=?').get(request.id);
      if (!row) deny('CAPABILITY_UNKNOWN_PROMOTION');
      if (row.state !== 'candidate') deny('CAPABILITY_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'APPROVE ' + row.review_hash) deny('CAPABILITY_APPROVAL_REQUIRED');
      const current = db.prepare("SELECT id,version FROM promotions WHERE capability=? AND state='active'").get(row.capability);
      if (current) db.prepare("UPDATE promotions SET state='superseded' WHERE id=?").run(current.id);
      db.prepare("UPDATE promotions SET state='active',activated_at=? WHERE id=?").run(t, row.id);
      appendEvent(row.capability, row.id, 'activated', { version: row.version, reviewHash: row.review_hash, previousVersion: current?.version ?? null, level: row.level });
      return view(db.prepare('SELECT * FROM promotions WHERE id=?').get(row.id));
    });
  }

  // Demote a capability back to locked. A demotion is a recorded
  // activation of the absence, so the chain shows the capability was
  // withdrawn and when. It is reviewed in exactly the same way as a
  // promotion, because losing a capability is an operational event.
  function demote(request) {
    if (!exact(request, ['capability', 'reviewHash', 'confirmation'])) deny('INVALID_CAPABILITY_APPROVAL');
    return tx(() => {
      const t = now();
      expire(t);
      const current = db.prepare("SELECT id,version,level FROM promotions WHERE capability=? AND state='active'").get(request.capability);
      if (!current) deny('CAPABILITY_NOT_ACTIVE');
      const row = db.prepare('SELECT * FROM promotions WHERE id=?').get(current.id);
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'DEMOTE ' + row.review_hash) deny('CAPABILITY_APPROVAL_REQUIRED');
      db.prepare("UPDATE promotions SET state='demoted' WHERE id=?").run(current.id);
      appendEvent(request.capability, current.id, 'demoted', { version: current.version, level: current.level, reviewHash: row.review_hash });
      return { capability: request.capability, state: 'locked', previousVersion: current.version, previousLevel: current.level };
    });
  }

  // The active promotion of a capability, or null when it is locked.
  function active(capability) {
    if (!CAPABILITIES.includes(capability)) deny('UNKNOWN_CAPABILITY');
    const row = db.prepare("SELECT * FROM promotions WHERE capability=? AND state='active'").get(capability);
    return row ? view(row) : null;
  }
  // The level of every capability, so a caller can see the whole picture
  // rather than probing capability by capability.
  function currentLevels() {
    const out = Object.fromEntries(CAPABILITIES.map(c => [c, 'locked']));
    for (const row of db.prepare("SELECT capability,level FROM promotions WHERE state='active'").all()) out[row.capability] = row.level;
    return out;
  }
  function list() {
    return db.prepare('SELECT * FROM promotions ORDER BY capability,version').all().map(view);
  }
  function inspect(id) {
    const row = db.prepare('SELECT * FROM promotions WHERE id=?').get(id);
    if (!row) deny('CAPABILITY_UNKNOWN_PROMOTION');
    return view(row);
  }
  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_CAPABILITY_LIMIT');
    return db.prepare('SELECT seq,at,kind,promotion_id,event,detail,entry_hash,prev_hash FROM capability_events ORDER BY seq DESC LIMIT ?').all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }
  // Recompute the whole chain. Verification fails closed at the first break.
  function verify() {
    const all = db.prepare('SELECT * FROM capability_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of all) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: all.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: all.length };
      const expected = sha(['capability-v1', r.seq, r.at, r.kind, r.promotion_id, r.event, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: all.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM capability_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: all.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: all.length };
    return { valid: true, brokenAt: null, reason: null, entries: all.length, headHash: prev };
  }
  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ propose, activate, demote, active, currentLevels, list, inspect, events, verify, close, capabilities: CAPABILITIES, levels: LEVELS });
}
