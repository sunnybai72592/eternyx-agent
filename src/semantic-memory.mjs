import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// Semantic memory and trajectory recall.
//
// The retrieval the runtime had before this module was lexical: terms were
// normalised, rare terms were weighted, and two records matched when they
// shared words. That is a spelling match, not a meaning match. A record about
// "the aggregate of the batch" was invisible to a query about "the total of
// the run", and no amount of score tuning would change that, because the two
// texts share no tokens.
//
// What this module adds is a deterministic *concept projection*. A small,
// reviewed lexicon maps surface terms to concepts; a record and a query are
// both projected onto the concepts they mention, and two records match when
// they talk about the same thing even if they use different words.
//
// Three properties are deliberate:
//
//   1. It is local and deterministic. There is no embedding model, no
//      provider call, no network. The same corpus and query always give the
//      same projection and the same ranking. `perception.semantic` stays
//      locked in the kernel; this is not that capability by another name.
//
//   2. It is a projection, not comprehension. The lexicon is a fixed list of
//      concepts that a human wrote down. Anything outside it contributes
//      tokens but no concepts, and the module reports which of the two carried
//      the match so a reader can see when a ranking was conceptual and when
//      it was merely lexical.
//
//   3. It is verifiable. Every stored record keeps the hash of its own
//      content and the hash of its own projection. `verify()` recomputes both
//      from the stored body, so a silently edited record cannot hide behind a
//      stale index.
//
// Trajectory recall is the same projection applied to a different question:
// not "which records resemble this text" but "what did we do last time
// something like this came up". An agent run is recorded as a trajectory and
// later recalled by objective similarity, so a repeated objective can be
// answered from what actually happened rather than from what was intended.
const APP = 1163152765, SCHEMA = 1, MAX_RECORDS = 512, MAX_TRAJECTORIES = 256;
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');

// A reviewed concept lexicon. The key is the concept, the value is the list of
// surface terms that indicate it. Terms are matched by stem prefix, so
// "verification", "verified" and "verifies" all indicate the same concept.
//
// This list is deliberately small and deliberately human. It is not a learned
// representation and it does not grow on its own: adding a concept is a
// reviewed code change, exactly like adding a tool.
export const CONCEPTS = Object.freeze({
  'arithmetic.total': ['sum', 'total', 'add', 'addition', 'aggregate'],
  'objective.goal': ['objective', 'goal', 'target', 'aim'],
  'verification.evidence': ['verif', 'receipt', 'evidence', 'proof', 'confirm'],
  'scheduling.work': ['schedul', 'queue', 'dispatch', 'worker', 'job'],
  'retry.recovery': ['retry', 'retri', 'backoff', 'recover', 'transient', 'crash'],
  'governance.policy': ['polic', 'promotion', 'approv', 'review', 'gate'],
  'memory.recall': ['memor', 'recall', 'remember', 'context'],
  'security.access': ['authoriz', 'permission', 'credential', 'scope', 'deny', 'secret'],
  'latency.performance': ['latency', 'performance', 'slow', 'timeout', 'throughput'],
  'cost.economics': ['cost', 'price', 'spend', 'budget'],
  'failure.incident': ['error', 'fail', 'refus', 'denial', 'exception', 'incident'],
  'data.reporting': ['report', 'metric', 'statistic', 'analytic', 'dashboard'],
  'text.processing': ['text', 'word', 'character', 'line', 'pattern', 'find'],
  'model.inference': ['model', 'llm', 'prompt', 'inference'],
  'memory.trajectory': ['traject', 'run', 'history', 'previous']
});

const STOP = new Set('a an and are as at be by for from in is it of on or that the this to was were with we i our you your they their he she them us but not no if then than so such can could will would shall should may might must do does did done have has had having about into over under again once here there when where why how all any both each few more most other some only own same too very just'.split(' '));

// A deliberately small stemmer. It exists to collapse inflections so that
// "verified" and "verify" are one term, not to be linguistics.
function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  return word;
}

function tokens(text) {
  const raw = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const out = [];
  for (const w of raw) {
    if (STOP.has(w)) continue;
    if (w.length < 2) continue;
    out.push(stem(w));
  }
  return out;
}

// Two stems match when they are equal, or when one is a prefix of the other
// and the prefix is long enough not to be a coincidence.
function stemMatch(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4) {
    if (a.startsWith(b)) return true;
    if (b.startsWith(a)) return true;
  }
  return false;
}

// The concept projection of a text: the concepts it mentions and the stems it
// uses. Both are deterministic and both are derived only from the text.
export function project(text) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) deny('INVALID_SEMANTIC_TEXT');
  if (Buffer.byteLength(text, 'utf8') > 8192) deny('INVALID_SEMANTIC_TEXT');
  const stems = tokens(text);
  const stemSet = new Set(stems);
  const concepts = [];
  for (const [concept, terms] of Object.entries(CONCEPTS)) {
    let hits = 0;
    for (const term of terms) {
      const target = stem(term);
      for (const s of stemSet) if (stemMatch(s, target)) { hits++; break; }
    }
    if (hits > 0) concepts.push(concept);
  }
  concepts.sort();
  return { stems: [...new Set(stems)].sort(), concepts };
}

function digestProjection(p) {
  return sha(JSON.stringify({ stems: p.stems, concepts: p.concepts }));
}

// Dice overlap over the two stem sets, in integer basis points.
function stemOverlap(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  let shared = 0;
  for (const s of a) if (setB.has(s)) shared++;
  return Math.floor(20000 * shared / (a.length + b.length));
}

// Concept overlap in integer basis points. A concept that only one side
// mentions contributes nothing, which is what makes a conceptual match
// different from a lexical one.
function conceptOverlap(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  const shared = a.filter(c => setB.has(c));
  return Math.floor(20000 * shared.length / (a.length + b.length));
}

// The record kinds the semantic store holds. A record is a piece of durable
// knowledge with a title and a body, scoped to one actor and one tenant.
export const SEMANTIC_KINDS = Object.freeze(['knowledge', 'procedure', 'incident', 'note']);
// The outcomes a recorded trajectory may have ended in.
export const TRAJECTORY_OUTCOMES = Object.freeze(['completed', 'failed', 'incomplete', 'refused']);

// Rank the caller's already scoped memory handle by meaning rather than by
// spelling. The handle is the one from src/memory.mjs, so the caller keeps
// the consent model it already has: this function reads records it was
// given and never selects, injects or stores anything on its own.
export function semanticRank(memory, query, limit = 20) {
  if (!memory || typeof memory.list !== 'function') deny('INVALID_SEMANTIC_QUERY');
  if (typeof query !== 'string' || !query.isWellFormed() || query.includes('\0') || Buffer.byteLength(query, 'utf8') > 256) deny('INVALID_SEMANTIC_QUERY');
  if (!integer(limit, 1, 20)) deny('INVALID_SEMANTIC_QUERY');
  const q = project(query);
  if (q.stems.length === 0) deny('INVALID_SEMANTIC_QUERY');
  const rows = memory.list();
  if (rows.length > 128) deny('MEMORY_CAPACITY');
  return rows.map(record => {
    const p = project((record.title ?? '') + '\n' + (record.body ?? ''));
    const conceptScore = conceptOverlap(q.concepts, p.concepts);
    const stemScore = stemOverlap(q.stems, p.stems);
    const sharedConcepts = q.concepts.filter(c => p.concepts.includes(c));
    const stemSet = new Set(p.stems);
    const sharedTerms = q.stems.filter(s => stemSet.has(s));
    return {
      record,
      score: Math.floor((60 * conceptScore + 40 * stemScore) / 100),
      conceptScore,
      stemScore,
      sharedConcepts,
      sharedTerms,
      matchedBy: sharedConcepts.length > 0 && sharedTerms.length > 0 ? 'concept+terms' : sharedConcepts.length > 0 ? 'concept' : 'terms'
    };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0)).slice(0, limit);
}

export function openSemanticMemory(path, { mode = 'locked', scope, clock = Date.now } = {}) {
  if (mode !== 'offline-rehearsal') deny('SEMANTIC_MEMORY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_SEMANTIC_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_SEMANTIC_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_SEMANTIC_CLOCK');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_SEMANTIC_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('SEMANTIC_MEMORY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_SEMANTIC_DATABASE');
        db.exec("CREATE TABLE semantic_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; INSERT INTO semantic_meta VALUES(1,'" + JSON.stringify(owner) + "',0);" +
          "CREATE TABLE semantic_records(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,kind TEXT NOT NULL, title TEXT NOT NULL,body TEXT NOT NULL,content_hash TEXT NOT NULL,projection_hash TEXT NOT NULL,stems TEXT NOT NULL,concepts TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT;" +
          "CREATE TABLE semantic_trajectories(id TEXT PRIMARY KEY,actor TEXT NOT NULL,tenant TEXT NOT NULL,objective TEXT NOT NULL,steps TEXT NOT NULL,outcome TEXT NOT NULL,projection_hash TEXT NOT NULL,stems TEXT NOT NULL,concepts TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_SEMANTIC_SCHEMA');
      const m = db.prepare('SELECT scope FROM semantic_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('SEMANTIC_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('SEMANTIC_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM semantic_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_SEMANTIC_CLOCK');
    db.prepare('UPDATE semantic_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function recordView(row) {
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      concepts: JSON.parse(row.concepts),
      createdAt: row.created_at,
      contentHash: row.content_hash,
      projectionHash: row.projection_hash
    };
  }
  function trajectoryView(row) {
    return {
      id: row.id,
      objective: row.objective,
      steps: JSON.parse(row.steps),
      outcome: row.outcome,
      concepts: JSON.parse(row.concepts),
      createdAt: row.created_at
    };
  }
  function corpus() {
    return db.prepare('SELECT id,kind,title,body,stems,concepts FROM semantic_records WHERE actor=? AND tenant=?').all(owner.actor, owner.tenant)
      .map(r => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, stems: JSON.parse(r.stems), concepts: JSON.parse(r.concepts) }));
  }

  // Remember a record. The projection is computed at write time and stored
  // with the record, so a later query never has to trust the body.
  function remember(entry) {
    if (!exact(entry, ['kind', 'title', 'body'])) deny('INVALID_SEMANTIC_RECORD');
    if (!SEMANTIC_KINDS.includes(entry.kind)) deny('INVALID_SEMANTIC_KIND');
    if (typeof entry.title !== 'string' || !entry.title.isWellFormed() || entry.title.includes('\0') || entry.title.length < 1 || entry.title.length > 160) deny('INVALID_SEMANTIC_RECORD');
    if (typeof entry.body !== 'string' || !entry.body.isWellFormed() || entry.body.includes('\0') || entry.body.length > 4096) deny('INVALID_SEMANTIC_RECORD');
    const p = project(entry.title + '\n' + entry.body);
    return tx(() => {
      const t = now();
      const count = db.prepare('SELECT count(*) AS n FROM semantic_records').get().n;
      if (count >= MAX_RECORDS) deny('SEMANTIC_CAPACITY');
      const id = randomUUID();
      db.prepare('INSERT INTO semantic_records(id,actor,tenant,kind,title,body,content_hash,projection_hash,stems,concepts,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, owner.actor, owner.tenant, entry.kind, entry.title, entry.body,
          sha(JSON.stringify({ kind: entry.kind, title: entry.title, body: entry.body })),
          digestProjection(p), JSON.stringify(p.stems), JSON.stringify(p.concepts), t);
      return recordView(db.prepare('SELECT * FROM semantic_records WHERE id=?').get(id));
    });
  }

  // Recall by meaning. A query is projected the same way a record is, and the
  // score is a blend of concept overlap and stem overlap. The result says
  // which of the two carried the match, so a conceptual ranking is visibly
  // different from a lexical one.
  function recall(request) {
    if (!exact(request, ['query', 'limit', 'minSimilarity'])) deny('INVALID_SEMANTIC_QUERY');
    if (typeof request.query !== 'string' || !request.query.isWellFormed() || request.query.includes('\0') || Buffer.byteLength(request.query, 'utf8') > 1024) deny('INVALID_SEMANTIC_QUERY');
    if (!integer(request.limit, 1, 50)) deny('INVALID_SEMANTIC_QUERY');
    if (!integer(request.minSimilarity, 0, 10000)) deny('INVALID_SEMANTIC_QUERY');
    const q = project(request.query);
    if (q.stems.length === 0) deny('INVALID_SEMANTIC_QUERY');
    const rows = corpus();
    const scored = rows.map(row => {
      const conceptScore = conceptOverlap(q.concepts, row.concepts);
      const stemScore = stemOverlap(q.stems, row.stems);
      const score = Math.floor((60 * conceptScore + 40 * stemScore) / 100);
      const sharedConcepts = q.concepts.filter(c => row.concepts.includes(c));
      const stemSet = new Set(row.stems);
      const sharedTerms = q.stems.filter(s => stemSet.has(s));
      return { record: row, score, sharedConcepts, sharedTerms, conceptScore, stemScore };
    }).filter(hit => hit.score >= request.minSimilarity && hit.score > 0);
    scored.sort((a, b) => b.score - a.score || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0));
    return scored.slice(0, request.limit).map(hit => ({
      id: hit.record.id,
      kind: hit.record.kind,
      title: hit.record.title,
      body: hit.record.body,
      score: hit.score,
      conceptScore: hit.conceptScore,
      stemScore: hit.stemScore,
      sharedConcepts: hit.sharedConcepts,
      sharedTerms: hit.sharedTerms,
      matchedBy: hit.sharedConcepts.length > 0 && hit.sharedTerms.length > 0 ? 'concept+terms' : hit.sharedConcepts.length > 0 ? 'concept' : 'terms'
    }));
  }

  // Record a trajectory: what was attempted, in order, and how it ended.
  // This is the raw material for recalling what actually happened.
  function recordTrajectory(request) {
    if (!exact(request, ['objective', 'steps', 'outcome'])) deny('INVALID_SEMANTIC_TRAJECTORY');
    if (typeof request.objective !== 'string' || !request.objective.isWellFormed() || request.objective.includes('\0') || request.objective.length < 1 || request.objective.length > 2000) deny('INVALID_SEMANTIC_TRAJECTORY');
    if (!Array.isArray(request.steps) || request.steps.length > 64) deny('INVALID_SEMANTIC_TRAJECTORY');
    if (!request.steps.every(s => exact(s, ['tool', 'outcome']) && typeof s.tool === 'string' && s.tool.length > 0 && s.tool.length <= 64 && typeof s.outcome === 'string' && s.outcome.length > 0 && s.outcome.length <= 64)) deny('INVALID_SEMANTIC_TRAJECTORY');
    if (!TRAJECTORY_OUTCOMES.includes(request.outcome)) deny('INVALID_SEMANTIC_TRAJECTORY');
    const p = project(request.objective);
    return tx(() => {
      const t = now();
      const count = db.prepare('SELECT count(*) AS n FROM semantic_trajectories').get().n;
      if (count >= MAX_TRAJECTORIES) deny('SEMANTIC_CAPACITY');
      const id = randomUUID();
      db.prepare('INSERT INTO semantic_trajectories(id,actor,tenant,objective,steps,outcome,projection_hash,stems,concepts,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, owner.actor, owner.tenant, request.objective, JSON.stringify(request.steps), request.outcome,
          digestProjection(p), JSON.stringify(p.stems), JSON.stringify(p.concepts), t);
      return trajectoryView(db.prepare('SELECT * FROM semantic_trajectories WHERE id=?').get(id));
    });
  }

  // Recall past trajectories by objective similarity, so a repeated objective
  // can be answered from what happened rather than from what was planned.
  function recallTrajectories(request) {
    if (!exact(request, ['objective', 'limit', 'minSimilarity'])) deny('INVALID_SEMANTIC_QUERY');
    if (typeof request.objective !== 'string' || !request.objective.isWellFormed() || request.objective.includes('\0') || Buffer.byteLength(request.objective, 'utf8') > 1024) deny('INVALID_SEMANTIC_QUERY');
    if (!integer(request.limit, 1, 50)) deny('INVALID_SEMANTIC_QUERY');
    if (!integer(request.minSimilarity, 0, 10000)) deny('INVALID_SEMANTIC_QUERY');
    const q = project(request.objective);
    if (q.stems.length === 0) deny('INVALID_SEMANTIC_QUERY');
    const rows = db.prepare('SELECT * FROM semantic_trajectories WHERE actor=? AND tenant=? ORDER BY created_at DESC').all(owner.actor, owner.tenant);
    const scored = rows.map(row => {
      const stems = JSON.parse(row.stems), concepts = JSON.parse(row.concepts);
      const conceptScore = conceptOverlap(q.concepts, concepts);
      const stemScore = stemOverlap(q.stems, stems);
      return {
        trajectory: trajectoryView(row),
        score: Math.floor((60 * conceptScore + 40 * stemScore) / 100),
        sharedConcepts: q.concepts.filter(c => concepts.includes(c)),
        sharedTerms: q.stems.filter(s => stems.includes(s))
      };
    }).filter(hit => hit.score >= request.minSimilarity && hit.score > 0);
    scored.sort((a, b) => b.score - a.score || (a.trajectory.id < b.trajectory.id ? -1 : a.trajectory.id > b.trajectory.id ? 1 : 0));
    return scored.slice(0, request.limit).map(hit => ({
      id: hit.trajectory.id,
      objective: hit.trajectory.objective,
      steps: hit.trajectory.steps,
      outcome: hit.trajectory.outcome,
      score: hit.score,
      sharedConcepts: hit.sharedConcepts,
      sharedTerms: hit.sharedTerms,
      createdAt: hit.trajectory.createdAt
    }));
  }

  function list() { return corpus().map(r => ({ id: r.id, kind: r.kind, title: r.title, concepts: r.concepts })); }
  function trajectories() { return db.prepare('SELECT * FROM semantic_trajectories WHERE actor=? AND tenant=? ORDER BY created_at').all(owner.actor, owner.tenant).map(trajectoryView); }
  function inspect(id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) deny('INVALID_SEMANTIC_RECORD');
    const row = db.prepare('SELECT * FROM semantic_records WHERE id=?').get(id);
    if (!row) deny('SEMANTIC_UNKNOWN_RECORD');
    return recordView(row);
  }

  // Recompute every stored projection from the stored body. A record whose
  // body was edited out from under its index is reported, not hidden.
  function verify() {
    const rows = db.prepare('SELECT * FROM semantic_records WHERE actor=? AND tenant=?').all(owner.actor, owner.tenant);
    const checked = [];
    for (const row of rows) {
      const contentHash = sha(JSON.stringify({ kind: row.kind, title: row.title, body: row.body }));
      const p = project(row.title + '\n' + row.body);
      const projectionHash = digestProjection(p);
      const ok = contentHash === row.content_hash && projectionHash === row.projection_hash;
      checked.push({ id: row.id, valid: ok, contentHash: contentHash === row.content_hash, projectionHash: projectionHash === row.projection_hash });
    }
    const trows = db.prepare('SELECT * FROM semantic_trajectories WHERE actor=? AND tenant=?').all(owner.actor, owner.tenant);
    for (const row of trows) {
      const p = project(row.objective);
      checked.push({ id: row.id, valid: digestProjection(p) === row.projection_hash, contentHash: true, projectionHash: digestProjection(p) === row.projection_hash });
    }
    const invalid = checked.filter(c => !c.valid);
    return { valid: invalid.length === 0, records: checked.length, invalid: invalid.map(c => c.id) };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ remember, recall, recordTrajectory, recallTrajectories, list, trajectories, inspect, verify, close, concepts: CONCEPTS });
}
