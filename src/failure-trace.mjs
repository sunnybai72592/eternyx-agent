// The failure trace.
//
// P6 says a failure at three in the morning is a page and not a silence, and
// it says the page has to be able to name the cause. The system had metrics
// and it had service levels, but it had no trace: when a model call failed or
// a store came back broken, the numbers said that something was wrong and
// nothing said what.
//
// A trace here is a set of spans that belong to one failure. Each span names
// the subsystem it happened in, whether it ended in an error, and — when it
// did — the code that named the cause. The trace is durable and append-only,
// because a trace that is only in memory is a trace that is gone by the time
// anybody reads it.
//
// Two rules are deliberate. First, the cause is a code and a subsystem, never
// a value: a trace that carried the failing payload would carry whatever was
// in it. Second, the spans are not edited and not deleted, so the order in
// which the failure unfolded cannot be rewritten after the fact.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

export const FAILURE_TRACE_SCHEMA = 'eternyx-failure-trace-v1';

const APP = 1163152790, SCHEMA = 1;
const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');
const exactScope = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === 2 && label(v.actor) && label(v.tenant);

export function openFailureTrace(path, { mode = 'offline-rehearsal', scope = { actor: 'local-operator', tenant: 'local' }, clock = Date.now } = {}) {
  if (mode !== 'offline-rehearsal') deny('FAILURE_TRACE_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_FAILURE_TRACE_PATH');
  if (!exactScope(scope)) deny('INVALID_FAILURE_TRACE_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_FAILURE_TRACE_CLOCK');
  try { if (!lstatSync(path).isFile()) deny('INVALID_FAILURE_TRACE_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }

  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('FAILURE_TRACE_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }

  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_FAILURE_TRACE_DATABASE');
        db.exec("CREATE TABLE failure_trace_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL) STRICT; INSERT INTO failure_trace_meta VALUES(1,0);" +
          "CREATE TABLE spans(seq INTEGER PRIMARY KEY AUTOINCREMENT,span_id TEXT NOT NULL,trace_id TEXT NOT NULL,parent_id TEXT,name TEXT NOT NULL,subsystem TEXT NOT NULL,at INTEGER NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TABLE span_ends(seq INTEGER PRIMARY KEY AUTOINCREMENT,span_id TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,error_code TEXT,detail TEXT,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE INDEX spans_trace ON spans(trace_id,seq);" +
          "CREATE INDEX span_ends_span ON span_ends(span_id,seq);" +
          "CREATE TRIGGER span_no_update BEFORE UPDATE ON spans BEGIN SELECT RAISE(ABORT,'FAILURE_TRACE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER span_no_delete BEFORE DELETE ON spans BEGIN SELECT RAISE(ABORT,'FAILURE_TRACE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER span_end_no_update BEFORE UPDATE ON span_ends BEGIN SELECT RAISE(ABORT,'FAILURE_TRACE_APPEND_ONLY'); END;" +
          "CREATE TRIGGER span_end_no_delete BEFORE DELETE ON span_ends BEGIN SELECT RAISE(ABORT,'FAILURE_TRACE_APPEND_ONLY'); END;" +
          "PRAGMA application_id=1163152790; PRAGMA user_version=1;");
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_FAILURE_TRACE_SCHEMA');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('FAILURE_TRACE_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_CLOCK');
    db.prepare('UPDATE failure_trace_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }

  // Open a span. The span is written when it opens, so a process that dies
  // mid-failure leaves a span that says what it was doing when it died.
  function begin({ traceId, name, subsystem, parentId = null }) {
    if (!label(traceId)) deny('INVALID_TRACE_ID');
    if (!label(name)) deny('INVALID_SPAN_NAME');
    if (!label(subsystem)) deny('INVALID_SPAN_SUBSYSTEM');
    if (parentId !== null && !label(parentId)) deny('INVALID_SPAN_PARENT');
    return tx(() => {
      const t = now();
      const spanId = randomUUID();
      const parent = parentId === null ? null : db.prepare('SELECT span_id FROM spans WHERE span_id=?').get(parentId);
      if (parentId !== null && parent === undefined) deny('SPAN_PARENT_NOT_FOUND');
      const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM spans').get().s) + 1;
      const prev = db.prepare('SELECT entry_hash FROM spans ORDER BY seq DESC LIMIT 1').get();
      const prevHash = prev ? prev.entry_hash : '0'.repeat(64);
      const entryHash = sha(['failure-trace-v1', seq, t, spanId, traceId, parentId ?? '', name, subsystem, prevHash].join('\u0000'));
      db.prepare('INSERT INTO spans(seq,span_id,trace_id,parent_id,name,subsystem,at,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(seq, spanId, traceId, parentId, name, subsystem, t, prevHash, entryHash);
      return { spanId, traceId, parentId, name, subsystem, at: t };
    });
  }

  // Close a span with its outcome. An error span carries the code that named
  // the cause and nothing else: the detail is a short note, never a value.
  //
  // The closing is a new row and not an edit of the opening one, so the
  // record of what happened is append-only like everything else here.
  function end(spanId, { status = 'ok', errorCode = null, detail = null } = {}) {
    if (!label(spanId)) deny('INVALID_SPAN_ID');
    if (status !== 'ok' && status !== 'error') deny('INVALID_SPAN_STATUS');
    if (status === 'error' && !label(errorCode)) deny('INVALID_SPAN_ERROR_CODE');
    if (status === 'ok' && errorCode !== null) deny('INVALID_SPAN_ERROR_CODE');
    if (detail !== null && (typeof detail !== 'string' || detail.length > 256)) deny('INVALID_SPAN_DETAIL');
    return tx(() => {
      const row = db.prepare('SELECT * FROM spans WHERE span_id=?').get(spanId);
      if (row === undefined) deny('SPAN_NOT_FOUND');
      const closed = db.prepare('SELECT span_id FROM span_ends WHERE span_id=? LIMIT 1').get(spanId);
      if (closed !== undefined) deny('SPAN_ALREADY_ENDED');
      const t = now();
      const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM span_ends').get().s) + 1;
      const prev = db.prepare('SELECT entry_hash FROM span_ends ORDER BY seq DESC LIMIT 1').get();
      const prevHash = prev ? prev.entry_hash : '0'.repeat(64);
      const entryHash = sha(['failure-trace-end-v1', seq, t, spanId, status, errorCode ?? '', prevHash].join('\u0000'));
      db.prepare('INSERT INTO span_ends(seq,span_id,at,status,error_code,detail,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?)')
        .run(seq, spanId, t, status, errorCode, detail, prevHash, entryHash);
      return { spanId, traceId: row.trace_id, name: row.name, subsystem: row.subsystem, at: row.at, endedAt: t, status, errorCode, detail };
    });
  }

  // The trace, in the order it happened.
  //
  // The root cause is the first span that failed: the outermost thing that
  // broke, before the consequences that followed it.
  function trace(traceId) {
    if (!label(traceId)) deny('INVALID_TRACE_ID');
    open();
    const rows = db.prepare('SELECT * FROM spans WHERE trace_id=? ORDER BY seq').all(traceId);
    if (rows.length === 0) deny('TRACE_NOT_FOUND');
    const ends = new Map(db.prepare('SELECT * FROM span_ends ORDER BY seq').all().map(row => [row.span_id, row]));
    const spans = rows.map(row => {
      const end = ends.get(row.span_id);
      return {
        seq: row.seq,
        spanId: row.span_id,
        parentId: row.parent_id,
        name: row.name,
        subsystem: row.subsystem,
        at: row.at,
        endedAt: end ? end.at : null,
        status: end ? end.status : 'open',
        errorCode: end ? end.error_code : null,
        detail: end ? end.detail : null
      };
    });
    const failed = spans.filter(span => span.status === 'error');
    const cause = failed.length === 0 ? null : failed[0];
    return {
      traceId,
      spans,
      rootCause: cause === null ? null : { code: cause.errorCode, subsystem: cause.subsystem, spanId: cause.spanId, name: cause.name },
      causeNamed: cause !== null,
      openSpans: spans.filter(span => span.status === 'open').length
    };
  }

  function traces({ limit = 100 } = {}) {
    if (!integer(limit, 1, 10000)) deny('INVALID_TRACE_LIMIT');
    open();
    const rows = db.prepare('SELECT trace_id,count(*) AS spans FROM spans GROUP BY trace_id ORDER BY max(seq) DESC LIMIT ?').all(limit);
    return rows.map(row => ({ traceId: row.trace_id, spans: row.spans }));
  }

  // The chain over the spans, recomputed. A trace that has been edited does
  // not verify, and the drill that reads it says so.
  function verify() {
    open();
    const rows = db.prepare('SELECT * FROM spans ORDER BY seq').all();
    let prevHash = '0'.repeat(64);
    let brokenAt = null;
    for (const row of rows) {
      const expected = sha(['failure-trace-v1', row.seq, row.at, row.span_id, row.trace_id, row.parent_id ?? '', row.name, row.subsystem, prevHash].join('\u0000'));
      if (expected !== row.entry_hash || row.prev_hash !== prevHash) { brokenAt = row.seq; break; }
      prevHash = row.entry_hash;
    }
    const ends = db.prepare('SELECT * FROM span_ends ORDER BY seq').all();
    let endPrev = '0'.repeat(64);
    let endBrokenAt = null;
    for (const row of ends) {
      const expected = sha(['failure-trace-end-v1', row.seq, row.at, row.span_id, row.status, row.error_code ?? '', endPrev].join('\u0000'));
      if (expected !== row.entry_hash || row.prev_hash !== endPrev) { endBrokenAt = row.seq; break; }
      endPrev = row.entry_hash;
    }
    return {
      valid: brokenAt === null && endBrokenAt === null,
      brokenAt,
      endsBrokenAt: endBrokenAt,
      entries: rows.length,
      ends: ends.length,
      headHash: prevHash
    };
  }

  function close() { if (!closed) { db.close(); closed = true; } }

  return Object.freeze({ begin, end, trace, traces, verify, close });
}
