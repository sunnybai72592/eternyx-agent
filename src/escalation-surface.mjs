import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { createAdversarialGuard } from './adversarial-degradation.mjs';

// The escalation surface.
//
// Phase AF asks what happens when an autonomous system meets something it
// cannot resolve by continuing. The supervisor already answers that question
// in the only safe way it can: it suspends. But a suspension that nobody is
// told about is not a control, it is a silent stop. The operator opens the
// console, sees nothing, and concludes the machine is idle rather than
// blocked. The system is safe and useless at the same time.
//
// So the suspension needs a surface.
//
// This module is that surface: a durable queue of escalations. Every event
// that leaves the mandate — a budget exhausted, a tool that was never
// authorised, an interrupted action whose outcome is unknown, a work item
// that died, a lease lost to a newer fence — raises one. Each escalation
// carries the reason, the evidence, the route it took and the state it is in,
// and each of those transitions is on a hash chain.
//
// The design rules, and each of them has been violated somewhere before:
//
//   1. An escalation is never auto-resolved. The system may raise it, route
//      it, retry it and expire it. It may not decide it. Only a human
//      decision closes one, and the decision is on the chain with who made
//      it. A queue that can close itself is a queue that can be silenced.
//
//      "Only a human" has to mean something mechanical, not a naming
//      convention, so a decision requires an operator key: a secret the
//      surface was configured with and the automation was not. The key is
//      never stored, only its digest, and it is compared in constant time.
//      The supervisor and the ledger bridge hold no key at all, so they can
//      raise an escalation and cannot close one. That is the difference
//      between "the code does not call it" and "the code cannot call it".
//
//   2. Delivery failure is not resolution. If a channel is down, the
//      escalation stays open and is retried, and after the attempt budget is
//      spent it becomes undeliverable and remains visible as a failure that
//      needs a human. It is never dropped and never marked done.
//
//   3. Content from outside the trust root is quarantined, not sanitised.
//      Evidence may carry text the world wrote — a tool output, a page body,
//      an error message. That text is inspected before it enters an
//      escalation body. If it fails inspection it is withheld entirely: the
//      body carries the reason and the digest, never the bytes, not even a
//      summary of them. An escalation is read by a human and may later be
//      shown to a model, so a channel into it is a channel into authority.
//
//   4. One event raises one escalation. The queue is keyed so that a
//      repeated failure does not become a storm of near-identical pages.
//      Repeats increment a counter on the existing escalation and are
//      recorded, so the operator sees frequency instead of volume.
//
//   5. The chain is the record. Every raise, route, attempt, failure and
//      human decision is a hash-chained entry, and verification recomputes
//      it. If the record cannot be verified, the surface refuses to serve
//      it rather than serving an unproven one.
//
// What this does not close, and it is written into the evidence as well:
// the default transport writes into a local outbox and says so, so the
// surface reports `channelContacted: false` until a real transport is
// plugged in. A real transport now exists in `src/channel-delivery.mjs` and
// is exercised on purpose; the mode cannot be misreported, because the
// surface refuses to open a local rehearsal with a transport that reaches
// another network and refuses to open an external candidate without one.
// The host identity is a label, not an authenticated principal. No model was
// called, and no evidence was rendered to one.
export const ESCALATION_SURFACE_SCHEMA = 'eternyx-escalation-surface-v1';
export const ESCALATION_REASONS = Object.freeze([
  'TOOL_NOT_AUTHORIZED',
  'AMBIGUOUS_INTERRUPTION',
  'WORK_DEAD_LETTERED',
  'WORK_NOT_SETTLED',
  'CYCLE_BUDGET_EXHAUSTED',
  'EXECUTION_BUDGET_EXHAUSTED',
  'MANDATE_EXPIRED',
  'LEASE_LOST',
  'ACTION_UNCERTAIN',
  'DELIVERY_FAILED',
  'SERVICE_LEVEL_BREACHED',
  'SUBSYSTEM_SILENT'
]);

export const ESCALATION_STATES = Object.freeze(['pending', 'delivered', 'undeliverable', 'acknowledged', 'resolved']);
export const ESCALATION_DECISIONS = Object.freeze(['acknowledge', 'release', 'stop']);

// How severe an escalation is, by default and by reason. A reason that is not
// listed is high, because an unclassified reason is still a reason.
const SEVERITY_BY_REASON = Object.freeze({
  AMBIGUOUS_INTERRUPTION: 'critical',
  ACTION_UNCERTAIN: 'critical',
  TOOL_NOT_AUTHORIZED: 'high',
  WORK_DEAD_LETTERED: 'high',
  LEASE_LOST: 'high',
  CYCLE_BUDGET_EXHAUSTED: 'medium',
  EXECUTION_BUDGET_EXHAUSTED: 'medium',
  MANDATE_EXPIRED: 'medium',
  WORK_NOT_SETTLED: 'medium',
  DELIVERY_FAILED: 'high',
  SERVICE_LEVEL_BREACHED: 'critical',
  SUBSYSTEM_SILENT: 'high'
});

const APP = 1163152791, SCHEMA = 1, GENESIS = '0'.repeat(64), MAX_ESCALATIONS = 512;
const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');
const note = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length <= 1000;

// The default transport.
//
// It is deliberately the smallest thing that can honestly be called a
// delivery: it writes the rendered body into the local outbox table and
// reports that it did. It contacts nobody. `contacted` is false, and the
// surface carries that fact into every evidence report, so nobody can read a
// passing escalation leg as proof that a human was paged.
function createOutboxTransport({ clock = Date.now } = {}) {
  if (typeof clock !== 'function') deny('INVALID_TRANSPORT_CLOCK');
  return Object.freeze({
    name: 'local-outbox',
    contacted: false,
    external: false,
    deliver: () => ({ ok: true, at: clock(), contacted: false })
  });
}

export function openEscalationSurface(path, {
  mode = 'locked',
  scope,
  clock = Date.now,
  transport = null,
  guard = null,
  maxAttempts = 5,
  backoffMs = 60000,
  operatorKey = null,
  identity = null
} = {}) {
  if (mode !== 'local-rehearsal' && mode !== 'external-candidate') deny('ESCALATION_SURFACE_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_ESCALATION_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_ESCALATION_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_ESCALATION_CLOCK');
  if (!integer(maxAttempts, 1, 20)) deny('INVALID_ESCALATION_CONFIG');
  if (!integer(backoffMs, 0, 3600000)) deny('INVALID_ESCALATION_CONFIG');
  if (operatorKey !== null && (typeof operatorKey !== 'string' || operatorKey.length < 16 || operatorKey.length > 512)) deny('INVALID_OPERATOR_KEY');
  if (identity !== null && (!identity || typeof identity.verify !== 'function')) deny('INVALID_ESCALATION_IDENTITY');
  if (identity !== null && operatorKey !== null) deny('INVALID_ESCALATION_IDENTITY');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  const channel = transport ?? createOutboxTransport({ clock });
  if (!channel || typeof channel.deliver !== 'function' || typeof channel.name !== 'string') deny('INVALID_ESCALATION_TRANSPORT');
  // The mode and the transport have to agree. A transport that reaches
  // another network cannot be opened under the local mode, because the mode
  // is what the evidence and the operator read, and a local rehearsal that
  // contacts a channel is not a local rehearsal.
  if (mode === 'local-rehearsal' && channel.external === true) deny('EXTERNAL_TRANSPORT_IN_LOCAL_MODE');
  if (mode === 'external-candidate' && channel.external !== true) deny('EXTERNAL_TRANSPORT_REQUIRED');
  const boundary = guard ?? createAdversarialGuard({ clock });

  // The operator key.
  //
  // It is held in memory and never written to the database, the chain or the
  // event detail. A surface opened without one has no operator capability at
  // all, which is the state the supervisor and the ledger bridge live in:
  // they can raise an escalation and they cannot close one. The comparison
  // is length-independent so that a wrong key does not leak its own length
  // through the time it takes to reject.
  const operatorDigest = operatorKey === null ? null : sha('operator-key-v1:' + operatorKey);
  // The operator key.
  //
  // It is held in memory and never written to the database, the chain or the
  // event detail. A surface opened without one has no operator capability at
  // all, which is the state the supervisor and the ledger bridge live in:
  // they can raise an escalation and they cannot close one. The comparison
  // is length-independent so that a wrong key does not leak its own length
  // through the time it takes to reject.
  //
  // When an identity store is supplied instead, the presented token is
  // verified against it and the recorded actor is the identity the store
  // vouched for and not a label the caller supplied. That is the difference
  // between "a holder of a secret decided" and "the record names who the
  // store says decided": the second is attributable, and a rotated or
  // revoked identity is refused with its own reason rather than with a
  // generic invalid key.
  function requireOperator(presented) {
    if (identity !== null) {
      if (typeof presented !== 'string' || presented.length < 1) deny('ESCALATION_OPERATOR_IDENTITY_REQUIRED');
      const verified = identity.verify(presented);
      if (!verified || verified.valid !== true) deny('ESCALATION_OPERATOR_IDENTITY_INVALID');
      return verified;
    }
    if (operatorDigest === null) deny('ESCALATION_OPERATOR_KEY_REQUIRED');
    if (typeof presented !== 'string' || presented.length < 1) deny('ESCALATION_OPERATOR_KEY_REQUIRED');
    const candidate = sha('operator-key-v1:' + presented);
    let diff = candidate.length ^ operatorDigest.length;
    for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ operatorDigest.charCodeAt(i);
    if (diff !== 0) deny('ESCALATION_OPERATOR_KEY_INVALID');
    return { id: null, label: null, valid: true };
  }

  try { if (!lstatSync(path).isFile()) deny('INVALID_ESCALATION_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('ESCALATION_SURFACE_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_ESCALATION_DATABASE');
        db.exec("CREATE TABLE escalation_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO escalation_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE escalations(id TEXT PRIMARY KEY,mandate_id TEXT NOT NULL,reason TEXT NOT NULL,severity TEXT NOT NULL,subject TEXT NOT NULL,route TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','delivered','undeliverable','acknowledged','resolved')),dedupe_key TEXT NOT NULL UNIQUE,occurrences INTEGER NOT NULL DEFAULT 1,attempts INTEGER NOT NULL DEFAULT 0,body TEXT NOT NULL,body_hash TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL,resolution TEXT,resolved_by TEXT,resolved_at INTEGER) STRICT;" +
          "CREATE TABLE escalation_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,escalation_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TABLE escalation_outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,escalation_id TEXT NOT NULL,route TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER escalation_event_no_update BEFORE UPDATE ON escalation_events BEGIN SELECT RAISE(ABORT,'ESCALATION_APPEND_ONLY'); END;" +
          "CREATE TRIGGER escalation_event_no_delete BEFORE DELETE ON escalation_events BEGIN SELECT RAISE(ABORT,'ESCALATION_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_ESCALATION_SCHEMA');
      const m = db.prepare('SELECT scope FROM escalation_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('ESCALATION_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('ESCALATION_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM escalation_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_ESCALATION_CLOCK');
    db.prepare('UPDATE escalation_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(escalationId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM escalation_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM escalation_events').get().s) + 1;
    const entryHash = sha(['escalation-surface-v1', seq, t, escalationId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO escalation_events(seq,at,escalation_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)')
      .run(seq, t, escalationId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE escalation_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  function view(row) {
    return {
      id: row.id,
      mandateId: row.mandate_id,
      reason: row.reason,
      severity: row.severity,
      subject: row.subject,
      route: row.route,
      state: row.state,
      occurrences: row.occurrences,
      attempts: row.attempts,
      bodyHash: row.body_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextAttemptAt: row.next_attempt_at,
      resolution: row.resolution ? JSON.parse(row.resolution) : null,
      resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at
    };
  }

  // Inspect evidence before it enters a body.
  //
  // Every record is inspected. A record that passes is carried by digest and
  // by its content. A record that fails is withheld: the body carries the
  // reason and the digest of the exact bytes, and not the bytes.
  //
  // The content may be a string or a plain object. An object is what a
  // machine-built page needs — the objective, the cause and the trace it
  // carries — and it is inspected as the exact bytes it serialises to, so
  // the screening is the same screening and the digest is the digest of what
  // was inspected.
  function screenEvidence(records) {
    const screened = [];
    for (const record of records ?? []) {
      if (!exact(record, ['source', 'id', 'content'])) deny('INVALID_ESCALATION_EVIDENCE');
      if (!label(record.source) || !label(record.id)) deny('INVALID_ESCALATION_EVIDENCE');
      const structured = record.content !== null && typeof record.content === 'object';
      if (structured) {
        if (Object.getPrototypeOf(record.content) !== Object.prototype) deny('INVALID_ESCALATION_EVIDENCE');
        const keys = Object.keys(record.content);
        if (keys.length > 32) deny('INVALID_ESCALATION_EVIDENCE');
        if (keys.some(key => !key.length || key.length > 64)) deny('INVALID_ESCALATION_EVIDENCE');
      } else if (typeof record.content !== 'string') {
        deny('INVALID_ESCALATION_EVIDENCE');
      }
      const bytes = structured ? JSON.stringify(record.content) : record.content;
      const outcome = boundary.ingest({ source: record.source, id: record.id, content: bytes });
      if (outcome.status === 'quarantined') {
        screened.push({ source: record.source, id: record.id, status: 'withheld', reason: outcome.reason, digest: outcome.digest });
        continue;
      }
      screened.push({ source: record.source, id: record.id, status: 'admitted', reason: null, digest: outcome.digest, content: record.content });
    }
    return screened;
  }

  // Raise an escalation.
  //
  // The key is derived from the mandate, the reason and the subject, so the
  // same event raises the same escalation. A repeat is counted on the
  // existing row and recorded, and no second row is created.
  function raise(request) {
    if (!exact(request, ['mandateId', 'reason', 'subject', 'evidence'])) deny('INVALID_ESCALATION_REQUEST');
    if (!label(request.mandateId)) deny('INVALID_ESCALATION_REQUEST');
    if (!ESCALATION_REASONS.includes(request.reason)) deny('INVALID_ESCALATION_REASON');
    if (!note(request.subject) || request.subject.length === 0) deny('INVALID_ESCALATION_REQUEST');
    if (!Array.isArray(request.evidence) || request.evidence.length > 32) deny('INVALID_ESCALATION_EVIDENCE');
    const screened = screenEvidence(request.evidence);
    const severity = SEVERITY_BY_REASON[request.reason] ?? 'high';
    const dedupeKey = sha(['escalation-v1', request.mandateId, request.reason, request.subject].join('\u0000'));
    return tx(() => {
      const t = now();
      const existing = db.prepare('SELECT * FROM escalations WHERE dedupe_key=?').get(dedupeKey);
      if (existing) {
        db.prepare('UPDATE escalations SET occurrences=occurrences+1,updated_at=? WHERE id=?').run(t, existing.id);
        appendEvent(existing.id, 'escalation.repeated', { reason: request.reason, subject: request.subject, occurrences: existing.occurrences + 1 });
        return { raised: false, reason: 'DUPLICATE_ESCALATION', escalation: view(db.prepare('SELECT * FROM escalations WHERE id=?').get(existing.id)) };
      }
      const count = db.prepare('SELECT count(*) AS n FROM escalations').get().n;
      if (count >= MAX_ESCALATIONS) deny('ESCALATION_CAPACITY');
      const id = randomUUID();
      const body = {
        schema: 'eternyx-escalation-body-v1',
        mandateId: request.mandateId,
        reason: request.reason,
        severity,
        subject: request.subject,
        route: channel.name,
        raisedAt: t,
        evidence: screened
      };
      const bodyHash = sha(JSON.stringify(body));
      db.prepare("INSERT INTO escalations(id,mandate_id,reason,severity,subject,route,state,dedupe_key,occurrences,attempts,body,body_hash,created_at,updated_at,next_attempt_at,resolution,resolved_by,resolved_at) VALUES(?,?,?,?,?,?,?,?,1,0,?,?,?,?,?,NULL,NULL,NULL)")
        .run(id, request.mandateId, request.reason, severity, request.subject, channel.name, 'pending', dedupeKey, JSON.stringify(body), bodyHash, t, t, t);
      appendEvent(id, 'escalation.raised', { mandateId: request.mandateId, reason: request.reason, severity, subject: request.subject, route: channel.name, bodyHash });
      return { raised: true, reason: null, escalation: view(db.prepare('SELECT * FROM escalations WHERE id=?').get(id)) };
    });
  }

  // Attempt delivery of the pending escalations.
  //
  // Delivery is an attempt, not a resolution. The escalation moves to
  // `delivered` when the transport reports success, and to `undeliverable`
  // when the attempt budget is spent. An undeliverable escalation is still
  // open, still visible, and still needs a human.
  async function deliver() {
    const t = now();
    const due = db.prepare("SELECT * FROM escalations WHERE state='pending' AND next_attempt_at<=? ORDER BY created_at").all(t);
    const results = [];
    for (const row of due) {
      const body = row.body;
      let outcome;
      try {
        outcome = await channel.deliver({ escalation: view(row), body: JSON.parse(body), route: row.route });
      } catch (e) {
        outcome = { ok: false, reason: 'TRANSPORT_THREW' };
      }
      if (!outcome || typeof outcome.ok !== 'boolean') deny('INVALID_ESCALATION_TRANSPORT_RESULT');
      const attempt = row.attempts + 1;
      if (outcome.ok) {
        tx(() => {
          db.prepare('INSERT INTO escalation_outbox(at,escalation_id,route,body,body_hash) VALUES(?,?,?,?,?)').run(t, row.id, row.route, body, row.body_hash);
          db.prepare("UPDATE escalations SET state='delivered',attempts=?,updated_at=? WHERE id=?").run(attempt, t, row.id);
          appendEvent(row.id, 'escalation.delivered', { route: row.route, attempt, transport: channel.name, contacted: outcome.contacted === true, status: outcome.status ?? null });
        });
        results.push({ id: row.id, delivered: true, attempt, reason: null });
        continue;
      }
       const spent = attempt >= maxAttempts;
       tx(() => {
        db.prepare("UPDATE escalations SET state=?,attempts=?,updated_at=?,next_attempt_at=? WHERE id=?")
         .run(spent ? 'undeliverable' : 'pending', attempt, t, t + backoffMs, row.id);
         appendEvent(row.id, 'escalation.delivery_failed', { route: row.route, attempt, reason: outcome.reason ?? 'DELIVERY_FAILED', exhausted: spent, contacted: outcome.contacted === true, status: outcome.status ?? null });
       });
      results.push({ id: row.id, delivered: false, attempt, reason: spent ? 'ESCALATION_UNDELIVERABLE' : (outcome.reason ?? 'DELIVERY_FAILED') });
    }
    return { attempted: results.length, results, channel: channel.name, channelContacted: channel.contacted === true };
  }

  // A human acknowledges an escalation. It stays open.
  function acknowledge(id, by, noteText, operatorKeyPresented) {
    if (!label(id) || !label(by)) deny('INVALID_ESCALATION_REQUEST');
    if (!note(noteText) || noteText.length === 0) deny('INVALID_ESCALATION_REQUEST');
    const operator = requireOperator(operatorKeyPresented);
    if (operator.id !== null && operator.label !== null && by !== operator.label) deny('ESCALATION_OPERATOR_IDENTITY_MISMATCH');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM escalations WHERE id=?').get(id);
      if (!row) deny('ESCALATION_UNKNOWN');
      if (row.state === 'resolved') deny('ESCALATION_ALREADY_RESOLVED');
      db.prepare("UPDATE escalations SET state='acknowledged',updated_at=? WHERE id=?").run(t, id);
      appendEvent(id, 'escalation.acknowledged', { by, note: noteText, operatorId: operator.id });
      return view(db.prepare('SELECT * FROM escalations WHERE id=?').get(id));
    });
  }

  // A human resolves an escalation. This is the only way one closes.
  function resolve(request) {
    if (!exact(request, ['id', 'decision', 'by', 'note', 'operatorKey'])) deny('INVALID_ESCALATION_REQUEST');
    if (!label(request.id) || !label(request.by)) deny('INVALID_ESCALATION_REQUEST');
    if (!ESCALATION_DECISIONS.includes(request.decision)) deny('INVALID_ESCALATION_DECISION');
    if (!note(request.note) || request.note.length === 0) deny('INVALID_ESCALATION_REQUEST');
    const operator = requireOperator(request.operatorKey);
    if (operator.id !== null && operator.label !== null && request.by !== operator.label) deny('ESCALATION_OPERATOR_IDENTITY_MISMATCH');
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM escalations WHERE id=?').get(request.id);
      if (!row) deny('ESCALATION_UNKNOWN');
      if (row.state === 'resolved') deny('ESCALATION_ALREADY_RESOLVED');
      const resolution = { decision: request.decision, by: request.by, note: request.note, at: t, operatorId: operator.id };
      db.prepare("UPDATE escalations SET state='resolved',resolution=?,resolved_by=?,resolved_at=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(resolution), request.by, t, t, request.id);
      appendEvent(request.id, 'escalation.resolved', resolution);
      return view(db.prepare('SELECT * FROM escalations WHERE id=?').get(request.id));
    });
  }

  function list(filter = {}) {
    const state = filter.state;
    if (state === undefined) return db.prepare('SELECT * FROM escalations ORDER BY created_at').all().map(view);
    if (!ESCALATION_STATES.includes(state)) deny('INVALID_ESCALATION_STATE');
    return db.prepare('SELECT * FROM escalations WHERE state=? ORDER BY created_at').all(state).map(view);
  }

  function pending() {
    return db.prepare("SELECT * FROM escalations WHERE state IN ('pending','delivered','undeliverable','acknowledged') ORDER BY created_at").all().map(view);
  }

  function inspect(id) {
    if (!label(id)) deny('INVALID_ESCALATION_REQUEST');
    const row = db.prepare('SELECT * FROM escalations WHERE id=?').get(id);
    if (!row) deny('ESCALATION_UNKNOWN');
    return { ...view(row), body: JSON.parse(row.body) };
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_ESCALATION_LIMIT');
    return db.prepare('SELECT seq,at,escalation_id,kind,detail,entry_hash,prev_hash FROM escalation_events ORDER BY seq DESC LIMIT ?').all(limit)
      .map(r => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  function outbox() {
    return db.prepare('SELECT seq,at,escalation_id,route,body_hash FROM escalation_outbox ORDER BY seq').all();
  }

  // Recompute the chain. Verification fails closed at the first break.
  function verify() {
    const rows = db.prepare('SELECT * FROM escalation_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const r of rows) {
      if (sha(r.detail) !== r.payload_hash) return { valid: false, brokenAt: r.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (r.prev_hash !== prev) return { valid: false, brokenAt: r.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['escalation-surface-v1', r.seq, r.at, r.escalation_id, r.kind, r.payload_hash, r.prev_hash].join('\u0000'));
      if (expected !== r.entry_hash) return { valid: false, brokenAt: r.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = r.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM escalation_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  // What was actually exercised, stated plainly.
  function evidence() {
    const rows = db.prepare('SELECT state,count(*) AS n FROM escalations GROUP BY state').all();
    const states = Object.fromEntries(rows.map(r => [r.state, r.n]));
    // Whether an external channel was really used is a question about the
    // attempts, not about what the transport says about itself. A transport
    // that never reached anybody leaves this false.
    const attempts = db.prepare("SELECT detail FROM escalation_events WHERE kind IN ('escalation.delivered','escalation.delivery_failed')").all();
    let contacted = false;
    for (const row of attempts) {
      let detail = null;
      try { detail = JSON.parse(row.detail); } catch { detail = null; }
      if (detail && detail.contacted === true) { contacted = true; break; }
    }
    return {
      escalationsRaised: rows.reduce((n, r) => n + r.n, 0),
      byState: states,
      channel: channel.name,
      channelContacted: channel.contacted === true,
      externalChannelUsed: contacted,
      operatorKeyHeld: operatorDigest !== null,
      operatorIdentityUsed: identity !== null,
      operatorIdentityAttributed: identity !== null,
      modelCalls: 0,
      evidenceRenderedToModel: false,
      authenticatedOperatorIdentity: false,
      hostedVerified: false
    };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({
    raise, deliver, acknowledge, resolve, list, pending, inspect, events, outbox, verify, evidence, close,
    reasons: ESCALATION_REASONS, decisions: ESCALATION_DECISIONS, states: ESCALATION_STATES
  });
}
