import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { createAdversarialGuard } from './adversarial-degradation.mjs';

// The stale mandate watcher.
//
// A mandate can go quiet in two ways, and both of them are invisible:
//
//   1. It stops making progress. The supervisor keeps cycling, but every
//      cycle finds no work ready, or the host keeps the slot and settles
//      nothing. From the outside this looks exactly like a machine that is
//      busy.
//
//   2. It stops and waits for a human. The supervisor suspends on ambiguity,
//      the ledger keeps an action reserved, an escalation is raised — and
//      then nothing happens, because a human has not answered yet. Nothing
//      about that state is visible on a console that only shows missions.
//
// The escalation surface already says the quiet part out loud: "Both are
// correct and both are quiet ... the operator cannot tell the difference
// between 'nothing to do' and 'stopped and waiting for a decision it will
// never make on its own'." This module is the answer to that sentence. It
// watches the recorded state of the mandates and, when a mandate has gone
// quiet, it writes down that it has gone quiet and what a human is being
// asked to decide.
//
// The rules it obeys, and each of them exists because the obvious version
// would have lied:
//
//   1. It never fabricates activity. Quiet is measured from recorded events
//      and nothing else. A cycle that looked for work and found none is
//      recorded as an idle look, not as progress, so a mandate cannot look
//      busy by looking. A mandate the record says nothing about is reported
//      as silent rather than as working.
//
//   2. It never re-engages without a reviewed basis. The basis is the
//      supervisor's chain, the ledger's chain and the escalation surface's
//      chain, each verified before anything is derived. A chain that does
//      not verify yields no assessment and no record. The record commits to
//      the three chain heads it was computed from, so it can be re-derived
//      or shown to have been computed from a different history.
//
//   3. It records, it does not act. A re-engagement is a statement that a
//      human is being asked something. It does not resume a mandate, widen a
//      budget, deliver a message or contact anybody. Only a holder of the
//      operator key can acknowledge or resolve one, and the machine that
//      raised it can never close it.
//
//   4. The ask is derived, never authored. Every sentence in the record is
//      a template filled from the facts. No model wrote it, and no caller
//      supplied it.
//
// What this does not close, and it is written into the evidence as well: the
// scope is a caller-supplied label and not an authenticated person; the
// watcher reads the record and not the world, so it can be right about the
// log and wrong about the cause; a quiet window is a threshold and not a
// diagnosis, so a mandate that is genuinely working slowly is reported the
// same way as one that is stuck; the store is one SQLite file in one
// process, so nothing here is exercised across a network partition or
// against a hosted surface; no model was called and no external channel was
// contacted, so a re-engagement record is not a page and not a message.
export const STALE_MANDATE_SCHEMA = 'eternyx-stale-mandate-v1';

// Writing a re-engagement record is an explicit act. A watcher that fills a
// store with a record for every mandate it ever saw is a list, not a
// re-engagement.
export const RE_ENGAGEMENT_CONSENT = 'RECORD_STALE_MANDATE_RE_ENGAGEMENT';

// The states a re-engagement moves through. An acknowledged one is still
// open: a human has seen it and has not answered it yet.
export const RE_ENGAGEMENT_STATES = Object.freeze(['open', 'acknowledged', 'resolved']);

// The decisions a human can record. They are decisions about the mandate,
// and none of them is performed here — the record says what was decided and
// the mandate host does the rest.
export const RE_ENGAGEMENT_DECISIONS = Object.freeze(['continue', 'narrow', 'stop']);

// Why a mandate is being re-engaged.
export const STALE_REASONS = Object.freeze(['ESCALATED', 'QUIET']);

export const STALE_MANDATE_REFUSALS = Object.freeze([
  'STALE_MANDATE_LOCKED',
  'INVALID_STALE_MANDATE_CONFIG',
  'INVALID_STALE_MANDATE_SCOPE',
  'INVALID_STALE_MANDATE_CLOCK',
  'INVALID_STALE_MANDATE_SOURCE',
  'INVALID_STALE_MANDATE_REQUEST',
  'STALE_MANDATE_UNKNOWN',
  'STALE_MANDATE_NOT_STALE',
  'STALE_MANDATE_ALREADY_OPEN',
  'STALE_MANDATE_ALREADY_RESOLVED',
  'STALE_MANDATE_TAMPERED',
  'STALE_MANDATE_CHAIN_INVALID',
  'STALE_MANDATE_OPERATOR_KEY_REQUIRED',
  'STALE_MANDATE_OPERATOR_KEY_INVALID',
  'STALE_MANDATE_CAPACITY',
  'STALE_MANDATE_CLOSED'
]);

const APP = 1163152794, SCHEMA = 1, GENESIS = '0'.repeat(64), MAX_RE_ENGAGEMENTS = 256;

const deny = code => { throw Error(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sha = value => createHash('sha256').update(value).digest('hex');
const note = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length > 0 && value.length <= 1000;
const hasMethods = (source, methods) => source !== null && typeof source === 'object' && methods.every(method => typeof source[method] === 'function');

// The supervisor's event kinds that do not count as progress.
//
// A cycle that looked for work and found none is recorded as an idle look.
// Counting it as activity would let a mandate that is doing nothing at all
// look busy by looking repeatedly, which is the exact failure this module
// exists to catch.
const SUPERVISOR_IDLE_KINDS = Object.freeze(['idle']);

// The ledger's event kinds that count as the mandate making progress.
const LEDGER_ACTIVITY_KINDS = Object.freeze(['grant.acquired', 'grant.renewed', 'action.reserved', 'action.settled']);

export function openStaleMandateSurface(path, {
  mode = 'locked',
  scope,
  clock = Date.now,
  quietWindowMs = 60000,
  operatorKey = null,
  sources = null,
  guard = null
} = {}) {
  if (mode !== 'local-rehearsal') deny('STALE_MANDATE_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_STALE_MANDATE_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_STALE_MANDATE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_STALE_MANDATE_CLOCK');
  if (!integer(quietWindowMs, 1000, 86400000)) deny('INVALID_STALE_MANDATE_CONFIG');
  if (operatorKey !== null && (typeof operatorKey !== 'string' || operatorKey.length < 16 || operatorKey.length > 512)) deny('INVALID_STALE_MANDATE_CONFIG');
  const owner = { actor: scope.actor, tenant: scope.tenant };

  // The boundary.
  //
  // The objective of a mandate and the subject of an escalation can both
  // carry text the world wrote. The record quotes them, so they are
  // inspected before they are quoted. A field that fails inspection is
  // withheld whole — the record carries the reason and the digest, never the
  // bytes, not even a summary of them. A re-engagement is read by a human
  // and may later be shown to a model, so a channel into it is a channel
  // into authority.
  const boundary = guard ?? createAdversarialGuard({ clock });
  if (!boundary || typeof boundary.inspect !== 'function') deny('INVALID_STALE_MANDATE_CONFIG');

  // Inspect one free-text field and return either the text or the reason it
  // was withheld.
  function screen(field, content) {
    if (typeof content !== 'string' || content.length === 0) return { text: null, withheld: null };
    const outcome = boundary.inspect({ content });
    if (outcome.status === 'quarantined') return { text: null, withheld: { reason: outcome.reason, digest: outcome.digest } };
    return { text: content, withheld: null };
  }

  try { if (!lstatSync(path).isFile()) deny('INVALID_STALE_MANDATE_CONFIG'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('STALE_MANDATE_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('INVALID_STALE_MANDATE_CONFIG');
        db.exec("CREATE TABLE stale_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT;" +
          "INSERT INTO stale_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE reengagements(id TEXT PRIMARY KEY,mandate_id TEXT NOT NULL,actor TEXT NOT NULL,tenant TEXT NOT NULL,facts TEXT NOT NULL,chains TEXT NOT NULL,ask TEXT NOT NULL,ask_hash TEXT NOT NULL,facts_hash TEXT NOT NULL,basis_hash TEXT NOT NULL,record_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','acknowledged','resolved')),resolution TEXT,resolution_hash TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL) STRICT;" +
          "CREATE TABLE stale_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,reengagement_id TEXT NOT NULL,mandate_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER stale_event_no_update BEFORE UPDATE ON stale_events BEGIN SELECT RAISE(ABORT,'STALE_MANDATE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER stale_event_no_delete BEFORE DELETE ON stale_events BEGIN SELECT RAISE(ABORT,'STALE_MANDATE_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('INVALID_STALE_MANDATE_CONFIG');
      const m = db.prepare('SELECT scope FROM stale_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('INVALID_STALE_MANDATE_SCOPE');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('INVALID_STALE_MANDATE_CONFIG');
    });
  } catch (e) { db.close(); throw e; }

  // The operator key.
  //
  // It is held in memory and never written to the database, the chain or the
  // event detail. A surface opened without one has no operator capability at
  // all, which is the state the watcher lives in: it can raise a
  // re-engagement and it cannot close one. The comparison is
  // length-independent so a wrong key does not leak its own length through
  // the time it takes to reject.
  const operatorDigest = operatorKey === null ? null : sha('operator-key-v1:' + operatorKey);
  function requireOperator(presented) {
    if (operatorDigest === null) deny('STALE_MANDATE_OPERATOR_KEY_REQUIRED');
    if (typeof presented !== 'string' || presented.length < 1) deny('STALE_MANDATE_OPERATOR_KEY_INVALID');
    const candidate = sha('operator-key-v1:' + presented);
    let diff = candidate.length ^ operatorDigest.length;
    for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ operatorDigest.charCodeAt(i);
    if (diff !== 0) deny('STALE_MANDATE_OPERATOR_KEY_INVALID');
    return true;
  }

  function now() {
    const t = clock();
    const prev = db.prepare('SELECT last_ms FROM stale_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_STALE_MANDATE_CLOCK');
    db.prepare('UPDATE stale_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  function appendEvent(reengagementId, mandateId, kind, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM stale_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM stale_events').get().s) + 1;
    const entryHash = sha(['stale-mandate-v1', seq, t, reengagementId, mandateId, kind, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO stale_events(seq,at,reengagement_id,mandate_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(seq, t, reengagementId, mandateId, kind, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE stale_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  // The sources the watcher reads.
  //
  // The watcher never writes to them and never opens them: they are handed
  // in already open, and the watcher verifies their chains itself rather
  // than trusting a caller that says they are fine.
  function requireSources() {
    if (!sources || typeof sources !== 'object') deny('INVALID_STALE_MANDATE_SOURCE');
    if (!hasMethods(sources.supervisor, ['list', 'events', 'verify'])) deny('INVALID_STALE_MANDATE_SOURCE');
    if (!hasMethods(sources.ledger, ['mandates', 'events', 'verify'])) deny('INVALID_STALE_MANDATE_SOURCE');
    if (!hasMethods(sources.escalations, ['list', 'events', 'verify'])) deny('INVALID_STALE_MANDATE_SOURCE');
    return sources;
  }

  // The verified head of one source chain.
  //
  // A chain that does not verify yields nothing at all, not a partial
  // assessment: a re-engagement computed from a history that may have been
  // rewritten is worse than no re-engagement, because it looks like
  // attention and it is really a rumour.
  function chainState(source) {
    const verified = source.verify();
    if (!verified || verified.valid !== true) deny('STALE_MANDATE_CHAIN_INVALID');
    return { headHash: verified.headHash, entries: verified.entries };
  }

  // The mandate records, keyed by the human label.
  //
  // The three stores do not agree on what a mandate is called. The
  // supervisor records it under an opaque id and carries the human label
  // inside the manifest. The ledger records it under the supervisor's opaque
  // id. The escalation surface records it under whichever of the two the
  // raiser happened to use. The expectation contract and the console use the
  // human label.
  //
  // The watcher works in the human label, because that is the name the
  // console shows and the name a human can answer to, and it resolves the
  // other two through the supervisor's own record rather than guessing.
  function collectMandates(src) {
    const records = new Map();
    const bySupervisorId = new Map();
    for (const entry of src.supervisor.list()) {
      if (!entry || typeof entry.id !== 'string') continue;
      const human = entry.mandate && typeof entry.mandate.mandateId === 'string' && entry.mandate.mandateId.length > 0 ? entry.mandate.mandateId : null;
      const key = human ?? entry.id;
      bySupervisorId.set(entry.id, key);
      records.set(key, {
        mandateId: key,
        supervisorId: entry.id,
        ledgerId: null,
        supervisorState: typeof entry.state === 'string' ? entry.state : null,
        ledgerState: null,
        objective: typeof entry.mandate?.objective === 'string' && entry.mandate.objective.length > 0 ? entry.mandate.objective : null,
        installedAt: integer(entry.installedAt, 0, Number.MAX_SAFE_INTEGER) ? entry.installedAt : null,
        cyclesRun: integer(entry.cyclesRun, 0, Number.MAX_SAFE_INTEGER) ? entry.cyclesRun : 0,
        executions: integer(entry.executions, 0, Number.MAX_SAFE_INTEGER) ? entry.executions : 0
      });
    }
    for (const entry of src.ledger.mandates()) {
      if (!entry || typeof entry.mandateId !== 'string') continue;
      const key = bySupervisorId.get(entry.mandateId) ?? entry.mandateId;
      const existing = records.get(key);
      if (existing) {
        existing.ledgerId = entry.mandateId;
        existing.ledgerState = entry.state;
        if (integer(entry.installedAt, 0, Number.MAX_SAFE_INTEGER) && (existing.installedAt === null || entry.installedAt < existing.installedAt)) existing.installedAt = entry.installedAt;
      } else {
        records.set(key, {
          mandateId: key,
          supervisorId: null,
          ledgerId: entry.mandateId,
          supervisorState: null,
          ledgerState: entry.state,
          objective: null,
          installedAt: integer(entry.installedAt, 0, Number.MAX_SAFE_INTEGER) ? entry.installedAt : null,
          cyclesRun: 0,
          executions: 0
        });
      }
    }
    return { records, bySupervisorId };
  }

  // The last moment the mandate was recorded doing something.
  //
  // Only recorded events count. The supervisor's idle cycle is not progress,
  // and a mandate whose record says nothing at all is reported as silent
  // rather than as working.
  function lastActivity(src, mandate) {
    let latest = null;
    if (mandate.supervisorId !== null) {
      for (const event of src.supervisor.events(1000)) {
        if (event.mandate_id !== mandate.supervisorId) continue;
        if (SUPERVISOR_IDLE_KINDS.includes(event.kind)) continue;
        if (!integer(event.at, 0, Number.MAX_SAFE_INTEGER)) continue;
        if (latest === null || event.at > latest) latest = event.at;
      }
    }
    if (mandate.ledgerId !== null) {
      for (const event of src.ledger.events(1000)) {
        if (!LEDGER_ACTIVITY_KINDS.includes(event.kind)) continue;
        const detail = event.detail;
        if (!detail || detail.mandateId !== mandate.ledgerId) continue;
        if (!integer(event.at, 0, Number.MAX_SAFE_INTEGER)) continue;
        if (latest === null || event.at > latest) latest = event.at;
      }
    }
    return latest;
  }

  // The oldest escalation still waiting for a human.
  //
  // The oldest is the one the human should answer first: a second escalation
  // raised later is usually the same stall noticed again.
  function openEscalations(src, mandate, bySupervisorId) {
    const open = [];
    for (const escalation of src.escalations.list()) {
      if (!escalation || typeof escalation.mandateId !== 'string') continue;
      const key = bySupervisorId.get(escalation.mandateId) ?? escalation.mandateId;
      if (key !== mandate.mandateId) continue;
      if (escalation.state === 'resolved') continue;
      open.push(escalation);
    }
    open.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return open;
  }

  // The assessment of every mandate the record holds.
  //
  // This is a read. It writes nothing, it contacts nobody, and it returns
  // the reason each mandate is or is not being re-engaged.
  function assess() {
    open();
    const src = requireSources();
    const chains = {
      supervisor: chainState(src.supervisor),
      ledger: chainState(src.ledger),
      escalations: chainState(src.escalations)
    };
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_STALE_MANDATE_CLOCK');
    const { records, bySupervisorId } = collectMandates(src);
    const mandates = [];
    for (const mandate of records.values()) {
      const state = mandate.supervisorState ?? mandate.ledgerState;
      const live = mandate.supervisorState !== null
        ? (mandate.supervisorState === 'active' || mandate.supervisorState === 'suspended')
        : mandate.ledgerState === 'installed';
      const activityAt = lastActivity(src, mandate);
      const quietSince = activityAt ?? mandate.installedAt;
      const quietMs = quietSince === null ? null : Math.max(0, t - quietSince);
      const escalations = openEscalations(src, mandate, bySupervisorId);
      const escalation = escalations.length > 0 ? escalations[0] : null;
      const objective = screen('objective', mandate.objective);
      const subject = screen('escalation-subject', escalation ? escalation.subject : null);
      const reasons = [];
      if (escalation) reasons.push('ESCALATED');
      if (quietMs !== null && quietMs >= quietWindowMs) reasons.push('QUIET');
      mandates.push({
        mandateId: mandate.mandateId,
        state,
        live,
        objective: objective.text,
        objectiveWithheld: objective.withheld,
        installedAt: mandate.installedAt,
        lastActivityAt: activityAt,
        quietSince,
        quietMs,
        quietWindowMs,
        waitingMs: escalation && integer(escalation.createdAt, 0, Number.MAX_SAFE_INTEGER) ? Math.max(0, t - escalation.createdAt) : null,
        reasons,
        stale: live && reasons.length > 0,
        escalation: escalation ? {
          id: escalation.id,
          reason: escalation.reason,
          severity: escalation.severity,
          subject: subject.text,
          subjectWithheld: subject.withheld,
          raisedAt: escalation.createdAt,
          state: escalation.state
        } : null
      });
    }
    mandates.sort((a, b) => (a.mandateId < b.mandateId ? -1 : a.mandateId > b.mandateId ? 1 : 0));
    return {
      schema: STALE_MANDATE_SCHEMA,
      assessedAt: t,
      quietWindowMs,
      chains,
      mandates,
      stale: mandates.filter(mandate => mandate.stale).map(mandate => mandate.mandateId),
      derivedFrom: 'the recorded state only'
    };
  }

  // The ask.
  //
  // Every sentence is a template filled from the facts. Nothing here is
  // authored by a caller or written by a model, and an absent fact is named
  // as an absence rather than filled in.
  function renderAsk(facts) {
    const sentences = [];
    if (facts.objective) sentences.push(`Mandate ${facts.mandateId} was recorded as "${facts.objective}".`);
    else if (facts.objectiveWithheld) sentences.push(`What mandate ${facts.mandateId} was doing was withheld from this record (${facts.objectiveWithheld.reason}).`);
    else sentences.push(`The record does not say what mandate ${facts.mandateId} was doing.`);
    if (facts.quietMs !== null) sentences.push(`It has made no recorded progress for ${facts.quietMs} ms, against a quiet window of ${facts.quietWindowMs} ms.`);
    else sentences.push('The record holds no moment from which its quiet can be measured.');
    if (facts.escalation) {
      if (facts.escalation.subject) sentences.push(`An escalation "${facts.escalation.reason}" about "${facts.escalation.subject}" has been waiting for a human for ${facts.waitingMs} ms.`);
      else sentences.push(`An escalation "${facts.escalation.reason}" has been waiting for a human for ${facts.waitingMs} ms.`);
    }
    if (facts.reasons.includes('ESCALATED')) sentences.push('A human is asked to decide that escalation.');
    sentences.push('A human is asked to say whether the mandate should continue, be narrowed, or be stopped.');
    return sentences;
  }

  // The record view.
  //
  // The stored digests are recomputed on the way out, so a record edited
  // underneath the index is refused rather than served.
  function recordView(row) {
    if (!row) return null;
    const facts = JSON.parse(row.facts);
    const chains = JSON.parse(row.chains);
    const ask = JSON.parse(row.ask);
    const factsHash = sha(JSON.stringify(facts));
    const basisHash = sha(JSON.stringify({ facts, chains }));
    const askHash = sha(JSON.stringify(ask));
    const recordHash = sha(JSON.stringify({ factsHash, basisHash, askHash, chains, createdAt: row.created_at }));
    if (factsHash !== row.facts_hash || basisHash !== row.basis_hash || askHash !== row.ask_hash || recordHash !== row.record_hash) deny('STALE_MANDATE_TAMPERED');
    if (row.resolution !== null && row.resolution !== undefined) {
      if (sha(JSON.stringify(JSON.parse(row.resolution))) !== row.resolution_hash) deny('STALE_MANDATE_TAMPERED');
    }
    return {
      id: row.id,
      mandateId: row.mandate_id,
      facts,
      chains,
      ask,
      askHash,
      factsHash,
      basisHash,
      recordHash,
      state: row.state,
      resolution: row.resolution === null || row.resolution === undefined ? null : JSON.parse(row.resolution),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  // Record a re-engagement.
  //
  // The consent is checked first. The assessment is recomputed here rather
  // than taken from the caller's snapshot, so what is recorded is what is
  // true now, and the record commits to the three chain heads it was
  // computed from. A mandate that is not stale is refused rather than
  // recorded, and a mandate that already has an open record is not recorded
  // twice.
  function engage(request) {
    if (!exact(request, ['consent', 'mandateId'])) deny('INVALID_STALE_MANDATE_REQUEST');
    if (request.consent !== RE_ENGAGEMENT_CONSENT) deny('INVALID_STALE_MANDATE_REQUEST');
    if (!label(request.mandateId)) deny('INVALID_STALE_MANDATE_REQUEST');

    const survey = assess();
    const assessed = survey.mandates.find(mandate => mandate.mandateId === request.mandateId);
    if (!assessed) deny('STALE_MANDATE_UNKNOWN');
    if (!assessed.stale) deny('STALE_MANDATE_NOT_STALE');

    const existing = db.prepare("SELECT * FROM reengagements WHERE mandate_id=? AND state<>'resolved' ORDER BY created_at LIMIT 1").get(request.mandateId);
    if (existing) return { recorded: false, reason: 'STALE_MANDATE_ALREADY_OPEN', reEngagement: recordView(existing) };

    const facts = {
      mandateId: assessed.mandateId,
      objective: assessed.objective,
      objectiveWithheld: assessed.objectiveWithheld,
      state: assessed.state,
      reasons: assessed.reasons,
      quietSince: assessed.quietSince,
      quietMs: assessed.quietMs,
      quietWindowMs: assessed.quietWindowMs,
      waitingMs: assessed.waitingMs,
      escalation: assessed.escalation
    };
    const chains = survey.chains;
    const ask = renderAsk(facts);
    const factsHash = sha(JSON.stringify(facts));
    const basisHash = sha(JSON.stringify({ facts, chains }));
    const askHash = sha(JSON.stringify(ask));

    return tx(() => {
      const t = now();
      const count = db.prepare('SELECT count(*) AS n FROM reengagements').get().n;
      if (count >= MAX_RE_ENGAGEMENTS) deny('STALE_MANDATE_CAPACITY');
      const id = randomUUID();
      const recordHash = sha(JSON.stringify({ factsHash, basisHash, askHash, chains, createdAt: t }));
      db.prepare('INSERT INTO reengagements(id,mandate_id,actor,tenant,facts,chains,ask,ask_hash,facts_hash,basis_hash,record_hash,state,resolution,resolution_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?)')
        .run(id, assessed.mandateId, owner.actor, owner.tenant, JSON.stringify(facts), JSON.stringify(chains), JSON.stringify(ask), askHash, factsHash, basisHash, recordHash, 'open', t, t);
      appendEvent(id, assessed.mandateId, 'reengagement.recorded', { mandateId: assessed.mandateId, reasons: assessed.reasons, quietMs: assessed.quietMs, waitingMs: assessed.waitingMs, recordHash });
      return { recorded: true, reason: null, reEngagement: recordView(db.prepare('SELECT * FROM reengagements WHERE id=?').get(id)) };
    });
  }

  // The records this store holds.
  function list(filter = {}) {
    open();
    if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) deny('INVALID_STALE_MANDATE_REQUEST');
    const keys = Object.keys(filter);
    if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'state')) deny('INVALID_STALE_MANDATE_REQUEST');
    let rows;
    if (filter.state === undefined) rows = db.prepare('SELECT * FROM reengagements ORDER BY created_at').all();
    else {
      if (!RE_ENGAGEMENT_STATES.includes(filter.state)) deny('INVALID_STALE_MANDATE_REQUEST');
      rows = db.prepare('SELECT * FROM reengagements WHERE state=? ORDER BY created_at').all(filter.state);
    }
    return rows.map(recordView);
  }

  // The records a human still has to answer.
  function pending() {
    open();
    return db.prepare("SELECT * FROM reengagements WHERE state<>'resolved' ORDER BY created_at").all().map(recordView);
  }

  function inspect(id) {
    open();
    if (!label(id)) deny('INVALID_STALE_MANDATE_REQUEST');
    const row = db.prepare('SELECT * FROM reengagements WHERE id=?').get(id);
    if (!row) deny('STALE_MANDATE_UNKNOWN');
    return recordView(row);
  }

  // A human acknowledges a re-engagement. It stays open: a human has seen
  // it and has not answered it yet.
  function acknowledge(id, by, noteText, operatorKeyPresented) {
    if (!label(id) || !label(by)) deny('INVALID_STALE_MANDATE_REQUEST');
    if (!note(noteText)) deny('INVALID_STALE_MANDATE_REQUEST');
    requireOperator(operatorKeyPresented);
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM reengagements WHERE id=?').get(id);
      if (!row) deny('STALE_MANDATE_UNKNOWN');
      if (row.state === 'resolved') deny('STALE_MANDATE_ALREADY_RESOLVED');
      db.prepare("UPDATE reengagements SET state='acknowledged',updated_at=? WHERE id=?").run(t, id);
      appendEvent(id, row.mandate_id, 'reengagement.acknowledged', { by, note: noteText });
      return recordView(db.prepare('SELECT * FROM reengagements WHERE id=?').get(id));
    });
  }

  // A human resolves a re-engagement. This is the only way one closes, and
  // it records what was decided — it does not perform it.
  function resolve(request) {
    if (!exact(request, ['id', 'decision', 'by', 'note', 'operatorKey'])) deny('INVALID_STALE_MANDATE_REQUEST');
    if (!label(request.id) || !label(request.by)) deny('INVALID_STALE_MANDATE_REQUEST');
    if (!RE_ENGAGEMENT_DECISIONS.includes(request.decision)) deny('INVALID_STALE_MANDATE_REQUEST');
    if (!note(request.note)) deny('INVALID_STALE_MANDATE_REQUEST');
    requireOperator(request.operatorKey);
    return tx(() => {
      const t = now();
      const row = db.prepare('SELECT * FROM reengagements WHERE id=?').get(request.id);
      if (!row) deny('STALE_MANDATE_UNKNOWN');
      if (row.state === 'resolved') deny('STALE_MANDATE_ALREADY_RESOLVED');
      const resolution = { decision: request.decision, by: request.by, note: request.note, at: t };
      const resolutionHash = sha(JSON.stringify(resolution));
      db.prepare("UPDATE reengagements SET state='resolved',resolution=?,resolution_hash=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(resolution), resolutionHash, t, request.id);
      appendEvent(request.id, row.mandate_id, 'reengagement.resolved', resolution);
      return recordView(db.prepare('SELECT * FROM reengagements WHERE id=?').get(request.id));
    });
  }

  // Recompute the chain. Verification fails closed at the first break.
  function verify() {
    open();
    const rows = db.prepare('SELECT * FROM stale_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const row of rows) {
      if (sha(row.detail) !== row.payload_hash) return { valid: false, brokenAt: row.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length, headHash: null };
      if (row.prev_hash !== prev) return { valid: false, brokenAt: row.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length, headHash: null };
      const expected = sha(['stale-mandate-v1', row.seq, row.at, row.reengagement_id, row.mandate_id, row.kind, row.payload_hash, row.prev_hash].join('\u0000'));
      if (expected !== row.entry_hash) return { valid: false, brokenAt: row.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length, headHash: null };
      prev = row.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM stale_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length, headHash: head };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  function events(limit = 200) {
    open();
    if (!integer(limit, 1, 1000)) deny('INVALID_STALE_MANDATE_REQUEST');
    return db.prepare('SELECT seq,at,reengagement_id,mandate_id,kind,detail,entry_hash,prev_hash FROM stale_events ORDER BY seq DESC LIMIT ?').all(limit)
      .map(row => ({ ...row, detail: JSON.parse(row.detail) }));
  }

  // What was actually exercised, stated plainly.
  function evidence() {
    open();
    const total = db.prepare('SELECT count(*) AS n FROM reengagements').get().n;
    const openCount = db.prepare("SELECT count(*) AS n FROM reengagements WHERE state<>'resolved'").get().n;
    return {
      staleMandateExercised: true,
      reEngagementsRecorded: total,
      reEngagementsOpen: openCount,
      activityDerivedFromRecords: true,
      chainsVerifiedBeforeDeriving: true,
      reEngagementPerformsAnAction: false,
      operatorKeyHeld: operatorDigest !== null,
      externalChannelContacted: false,
      worldChecked: false,
      hostedVerified: false,
      modelCalls: 0
    };
  }

  function close() { if (!closed) { closed = true; db.close(); } }

  return Object.freeze({
    assess, engage, list, pending, inspect, acknowledge, resolve, verify, events, evidence, close,
    schema: STALE_MANDATE_SCHEMA,
    reasons: STALE_REASONS,
    states: RE_ENGAGEMENT_STATES,
    decisions: RE_ENGAGEMENT_DECISIONS,
    refusals: STALE_MANDATE_REFUSALS,
    recordConsent: RE_ENGAGEMENT_CONSENT,
    quietWindowMs
  });
}
