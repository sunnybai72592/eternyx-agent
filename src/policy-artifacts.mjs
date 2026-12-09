import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { validateRetryPolicy, RETRYABLE_ERRORS } from './retry-policy.mjs';

// Governed self-improvement.
//
// The system used to collect prospective forecasts and then refuse to act on
// them: four separate promotion paths ended in a hard denial
// (HYPOTHESIS_PROMOTION_LOCKED, GENERATION_PROMOTION_LOCKED,
// LEARNING_PROMOTION_LOCKED, EVOLUTION_PROMOTION_LOCKED). Collecting evidence
// you are structurally forbidden to use is not learning; it is a growing pile
// of unreviewed guesses.
//
// This module is the governed alternative. A policy change is not a mutation
// of running behaviour and it is not an automatic consequence of a good
// score. It is a *versioned artifact*:
//
//   propose -> review -> activate
//
// with a hash-chained record, an immutable version history, a rollback path
// and a kind-specific acceptance gate that the evidence must pass before a
// candidate may be activated at all.
//
// Three properties keep this from becoming the thing it replaces:
//
//   1. Nothing promotes itself. Every activation needs an explicit operator
//      review with the exact `APPROVE <reviewHash>` confirmation over the
//      candidate's manifest. There is no auto-promotion path in this file.
//   2. A promotion may only be as safe as the policy it replaces. The gates
//      are written so that a candidate can be refused by the system itself,
//      and the retry-policy gate in particular refuses any candidate that
//      widens the set of retryable failures.
//   3. Every version stays. Activating a new version supersedes the old one
//      but does not delete it, and a rollback is itself a reviewed, recorded
//      activation of an earlier version.
const APP = 1163152764, SCHEMA = 1, TTL = 300000, MAX_VERSIONS = 64;
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = v => createHash('sha256').update(v).digest('hex');
const GENESIS = '0'.repeat(64);

// The kinds of policy this registry may hold. A new kind is a code change,
// not an operator choice, so a caller cannot invent a policy namespace.
export const POLICY_KINDS = Object.freeze(['hypothesis.rule', 'retry.policy']);
const KIND_GATES = Object.freeze({
  'hypothesis.rule': 'hypothesis-gate',
  'retry.policy': 'retry-safety-gate'
});

// The retry-safety gate. A candidate retry policy may be more conservative
// than the current one, but it may never classify an error as retryable that
// the current policy treats as terminal. Widening the retryable set is how a
// self-improving system ends up re-running a governance denial.
function retrySafetyGate(candidate) {
  const p = candidate.payload;
  validateRetryPolicy({ maxAttempts: p.maxAttempts, baseDelayMs: p.baseDelayMs, maxDelayMs: p.maxDelayMs, jitter: p.jitter });
  const widened = candidate.payload.retryableCodes.filter(code => !RETRYABLE_ERRORS.has(code));
  if (widened.length > 0) return { gate: 'retry-safety-gate', passed: false, reason: 'RETRYABLE_SET_WIDENED', widened };
  return { gate: 'retry-safety-gate', passed: true, reason: null };
}

// The hypothesis gate. A hypothesis rule may only be activated when it has
// actually beaten the baseline on paired observations, and only when it has
// enough paired observations for the comparison to mean anything. A candidate
// that was never evaluated, or that lost, is refused by the system itself.
function hypothesisGate(candidate) {
  const m = candidate.evidence.metrics;
  if (!exact(m, ['paired', 'candidateWins', 'candidateLosses', 'baselineError', 'candidateError'])) deny('INVALID_POLICY_EVIDENCE');
  if (!integer(m.paired, 0, 100000) || !integer(m.candidateWins, 0, 100000) || !integer(m.candidateLosses, 0, 100000)) deny('INVALID_POLICY_EVIDENCE');
  if (!Number.isSafeInteger(m.baselineError) || !Number.isSafeInteger(m.candidateError) || m.baselineError < 0 || m.candidateError < 0) deny('INVALID_POLICY_EVIDENCE');
  if (m.paired < 3) return { gate: 'hypothesis-gate', passed: false, reason: 'INSUFFICIENT_PAIRED_EVIDENCE' };
  if (m.candidateWins <= m.candidateLosses) return { gate: 'hypothesis-gate', passed: false, reason: 'CANDIDATE_DID_NOT_IMPROVE' };
  if (m.candidateError >= m.baselineError) return { gate: 'hypothesis-gate', passed: false, reason: 'CANDIDATE_ERROR_NOT_LOWER' };
  return { gate: 'hypothesis-gate', passed: true, reason: null };
}

function gateFor(candidate) {
  if (candidate.kind === 'retry.policy') return retrySafetyGate(candidate);
  if (candidate.kind === 'hypothesis.rule') return hypothesisGate(candidate);
  deny('INVALID_POLICY_KIND');
}

// A candidate's payload must be a plain, bounded JSON object. A payload that
// is not JSON cannot be reviewed, replayed or rolled back.
function normalizePayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) deny('INVALID_POLICY_PAYLOAD');
  let copy;
  try { copy = structuredClone(payload); } catch { deny('INVALID_POLICY_PAYLOAD'); }
  const encoded = JSON.stringify(copy);
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 65536) deny('INVALID_POLICY_PAYLOAD');
  if (!same(copy, JSON.parse(encoded))) deny('INVALID_POLICY_PAYLOAD');
  return copy;
}

function normalizeRetryPayload(payload) {
  const p = normalizePayload(payload);
  if (!exact(p, ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'jitter', 'retryableCodes'])) deny('INVALID_POLICY_PAYLOAD');
  if (!Array.isArray(p.retryableCodes) || p.retryableCodes.length > 64 || p.retryableCodes.some(c => typeof c !== 'string' || c.length === 0 || c.length > 128)) deny('INVALID_POLICY_PAYLOAD');
  if (new Set(p.retryableCodes).size !== p.retryableCodes.length) deny('INVALID_POLICY_PAYLOAD');
  const policy = validateRetryPolicy({ maxAttempts: p.maxAttempts, baseDelayMs: p.baseDelayMs, maxDelayMs: p.maxDelayMs, jitter: p.jitter });
  return { ...policy, retryableCodes: [...p.retryableCodes].sort() };
}

export function openPolicyArtifacts(path, { mode = 'locked', scope, clock = Date.now } = {}) {
  if (mode !== 'offline-review') deny('POLICY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_POLICY_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_POLICY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_POLICY_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_POLICY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('POLICY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_POLICY_DATABASE');
        db.exec("CREATE TABLE policy_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO policy_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE policy_versions(id TEXT PRIMARY KEY,kind TEXT NOT NULL,version INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('candidate','active','superseded','expired')),manifest TEXT NOT NULL,review_hash TEXT NOT NULL,evidence TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,activated_at INTEGER,gate TEXT NOT NULL,gate_reason TEXT,UNIQUE(kind,version)) STRICT;" +
          "CREATE TABLE policy_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,version_id TEXT NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER policy_event_no_update BEFORE UPDATE ON policy_events BEGIN SELECT RAISE(ABORT,'POLICY_APPEND_ONLY'); END;" +
          "CREATE TRIGGER policy_event_no_delete BEFORE DELETE ON policy_events BEGIN SELECT RAISE(ABORT,'POLICY_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_POLICY_SCHEMA');
      const m = db.prepare('SELECT scope FROM policy_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('POLICY_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('POLICY_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM policy_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_POLICY_CLOCK');
    db.prepare('UPDATE policy_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(kind, versionId, event, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM policy_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM policy_events').get().s) + 1;
    const entryHash = sha(['policy-v1', seq, t, kind, versionId, event, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO policy_events(seq,at,kind,version_id,event,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, kind, versionId, event, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE policy_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, event, entryHash };
  }
  function expire(t) {
    db.prepare("UPDATE policy_versions SET state='expired' WHERE state='candidate' AND expires_at<=?").run(t);
  }
  function rows() {
    return db.prepare('SELECT * FROM policy_versions ORDER BY kind,version').all();
  }
  function view(row) {
    return {
      id: row.id,
      kind: row.kind,
      version: row.version,
      state: row.state,
      reviewHash: row.review_hash,
      manifest: JSON.parse(row.manifest),
      payload: JSON.parse(row.manifest).payload,
      evidence: JSON.parse(row.evidence),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      activatedAt: row.activated_at,
      gate: row.gate,
      gateReason: row.gate_reason
    };
  }
  function nextVersion(kind) {
    const row = db.prepare('SELECT coalesce(max(version),0) AS v FROM policy_versions WHERE kind=?').get(kind);
    return row.v + 1;
  }

  // Propose a candidate. The candidate is stored, versioned and evaluated
  // against its gate immediately, so a candidate that cannot pass is refused
  // before it is ever reviewed.
  function propose(request) {
    if (!exact(request, ['kind', 'payload', 'evidence'])) deny('INVALID_POLICY_REQUEST');
    if (!POLICY_KINDS.includes(request.kind)) deny('INVALID_POLICY_KIND');
    if (!exact(request.evidence, ['source', 'sourceHash', 'metrics'])) deny('INVALID_POLICY_EVIDENCE');
    if (!label(request.evidence.source) || !/^[a-f0-9]{64}$/.test(request.evidence.sourceHash)) deny('INVALID_POLICY_EVIDENCE');
    const payload = request.kind === 'retry.policy' ? normalizeRetryPayload(request.payload) : normalizePayload(request.payload);
    if (request.kind === 'retry.policy' && !exact(request.evidence.metrics, ['attempts'])) deny('INVALID_POLICY_EVIDENCE');
    if (request.kind === 'retry.policy' && !integer(request.evidence.metrics.attempts, 0, 1000000)) deny('INVALID_POLICY_EVIDENCE');
    const metrics = request.evidence.metrics;
    return tx(() => {
      const t = now();
      expire(t);
      const kind = request.kind;
      const count = db.prepare('SELECT count(*) AS n FROM policy_versions').get().n;
      if (count >= MAX_VERSIONS) deny('POLICY_CAPACITY');
      const version = nextVersion(kind);
      const candidate = { kind, payload, evidence: { source: request.evidence.source, sourceHash: request.evidence.sourceHash, metrics } };
      const gate = gateFor(candidate);
      const manifest = {
        schema: 'eternyx-policy-candidate-v1',
        scope: owner,
        kind,
        version,
        payload,
        evidence: candidate.evidence,
        gate: gate.gate,
        externalActions: false
      };
      const reviewHash = hash(manifest);
      const id = randomUUID();
      db.prepare('INSERT INTO policy_versions(id,kind,version,state,manifest,review_hash,evidence,created_at,expires_at,activated_at,gate,gate_reason) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?)')
        .run(id, kind, version, 'candidate', JSON.stringify(manifest), reviewHash, JSON.stringify(candidate.evidence), t, t + TTL, gate.gate, gate.reason ?? null);
      appendEvent(kind, id, 'proposed', { version, reviewHash, gate: gate.gate, gatePassed: gate.passed, gateReason: gate.reason ?? null });
      return { ...view(db.prepare('SELECT * FROM policy_versions WHERE id=?').get(id)), gatePassed: gate.passed };
    });
  }

  // Activate a candidate. This is the only path that changes what a consumer
  // sees, and it needs the exact typed confirmation over the candidate's own
  // manifest. A candidate that failed its gate cannot be activated at all.
  function activate(request) {
    if (!exact(request, ['id', 'reviewHash', 'confirmation'])) deny('INVALID_POLICY_APPROVAL');
    // The gate is evaluated before the transaction opens, so a refusal by the
    // system itself is recorded in the chain rather than rolled back with it.
    const candidateRow = db.prepare('SELECT * FROM policy_versions WHERE id=?').get(request.id);
    if (!candidateRow) deny('POLICY_UNKNOWN_VERSION');
    if (candidateRow.state !== 'candidate') deny('POLICY_INACTIVE');
    if (request.reviewHash !== candidateRow.review_hash || request.confirmation !== 'APPROVE ' + candidateRow.review_hash) deny('POLICY_APPROVAL_REQUIRED');
    const candidateManifest = JSON.parse(candidateRow.manifest);
    if (hash(candidateManifest) !== candidateRow.review_hash) deny('POLICY_INTEGRITY');
    const gate = gateFor({ kind: candidateRow.kind, payload: candidateManifest.payload, evidence: JSON.parse(candidateRow.evidence) });
    if (!gate.passed) {
      tx(() => { appendEvent(candidateRow.kind, candidateRow.id, 'activation_refused', { version: candidateRow.version, gate: gate.gate, reason: gate.reason }); });
      deny('POLICY_GATE_REFUSED');
    }
    return tx(() => {
      const t = now();
      expire(t);
      const row = db.prepare('SELECT * FROM policy_versions WHERE id=?').get(request.id);
      if (!row) deny('POLICY_UNKNOWN_VERSION');
      if (row.state !== 'candidate') deny('POLICY_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'APPROVE ' + row.review_hash) deny('POLICY_APPROVAL_REQUIRED');
      const manifest = JSON.parse(row.manifest);
      if (hash(manifest) !== row.review_hash) deny('POLICY_INTEGRITY');
      const previous = db.prepare("SELECT id,version FROM policy_versions WHERE kind=? AND state='active'").get(row.kind);
      if (previous) db.prepare("UPDATE policy_versions SET state='superseded' WHERE id=?").run(previous.id);
      db.prepare("UPDATE policy_versions SET state='active',activated_at=? WHERE id=?").run(t, row.id);
      appendEvent(row.kind, row.id, 'activated', { version: row.version, reviewHash: row.review_hash, previousVersion: previous?.version ?? null });
      return view(db.prepare('SELECT * FROM policy_versions WHERE id=?').get(row.id));
    });
  }

  // Roll back to an earlier version. A rollback is itself a recorded
  // activation, so the chain shows that the system moved backwards and why.
  function rollback(request) {
    if (!exact(request, ['kind', 'version', 'reviewHash', 'confirmation'])) deny('INVALID_POLICY_APPROVAL');
    return tx(() => {
      const t = now();
      expire(t);
      const row = db.prepare('SELECT * FROM policy_versions WHERE kind=? AND version=?').get(request.kind, request.version);
      if (!row) deny('POLICY_UNKNOWN_VERSION');
      if (row.state === 'candidate') deny('POLICY_INACTIVE');
      if (request.reviewHash !== row.review_hash || request.confirmation !== 'ROLLBACK ' + row.review_hash) deny('POLICY_APPROVAL_REQUIRED');
      const current = db.prepare("SELECT id,version FROM policy_versions WHERE kind=? AND state='active'").get(row.kind);
      if (current && current.id === row.id) deny('POLICY_ALREADY_ACTIVE');
      if (current) db.prepare("UPDATE policy_versions SET state='superseded' WHERE id=?").run(current.id);
      db.prepare("UPDATE policy_versions SET state='active',activated_at=? WHERE id=?").run(t, row.id);
      appendEvent(row.kind, row.id, 'rolled_back', { version: row.version, previousVersion: current?.version ?? null, reviewHash: row.review_hash });
      return view(db.prepare('SELECT * FROM policy_versions WHERE id=?').get(row.id));
    });
  }

  // The active artifact of a kind, or null. This is the only read a
  // consumer needs, and it is what the versioned policy surface exposes.
  function active(kind) {
    if (!POLICY_KINDS.includes(kind)) deny('INVALID_POLICY_KIND');
    const row = db.prepare("SELECT * FROM policy_versions WHERE kind=? AND state='active'").get(kind);
    return row ? view(row) : null;
  }
  function list() { return rows().map(view); }
  function inspect(id) {
    const row = db.prepare('SELECT * FROM policy_versions WHERE id=?').get(id);
    if (!row) deny('POLICY_UNKNOWN_VERSION');
    return view(row);
  }
  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_POLICY_LIMIT');
    return db.prepare('SELECT seq,at,kind,version_id,event,detail,entry_hash,prev_hash FROM policy_events ORDER BY seq DESC LIMIT ?').all(limit).map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }
  // Recompute the whole chain. Verification fails closed at the first break.
  function verify() {
    const rowsAll = db.prepare('SELECT * FROM policy_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rowsAll) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rowsAll.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rowsAll.length };
      const expected = sha(['policy-v1', r.seq, r.at, r.kind, r.version_id, r.event, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rowsAll.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM policy_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rowsAll.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rowsAll.length };
    return { valid: true, brokenAt: null, reason: null, entries: rowsAll.length, headHash: prev };
  }
  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ propose, activate, rollback, active, list, inspect, events, verify, close, kinds: POLICY_KINDS });
}

// The retry policy a consumer should use: the active artifact if there is
// one, otherwise the built-in default. The artifact may only narrow the
// retryable set, so this composition is always at least as conservative as
// the default.
export function effectiveRetryPolicy(store) {
  const artifact = store?.active?.('retry.policy');
  if (!artifact) return validateRetryPolicy(undefined);
  const p = artifact.payload;
  const policy = validateRetryPolicy({ maxAttempts: p.maxAttempts, baseDelayMs: p.baseDelayMs, maxDelayMs: p.maxDelayMs, jitter: p.jitter });
  const retryableCodes = p.retryableCodes.filter(code => RETRYABLE_ERRORS.has(code));
  return Object.freeze({ ...policy, retryableCodes: Object.freeze([...retryableCodes].sort()), source: 'policy-artifact', version: artifact.version });
}
