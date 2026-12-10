import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// Observability, service levels and incident response.
//
// The system measures a great deal: latency ceilings, token spend, call
// counts, chain validity, queue depths. But none of it answered the
// questions an operator asks at three in the morning:
//
//   1. Is the system inside its service level right now, and how much of the
//      error budget is left?
//   2. Are we burning that budget faster than we can afford to? A system at
//      99% success with a 99.9% objective is healthy today and already
//      doomed, and only the rate says so.
//   3. When it is not, what happened, who saw it, what was done and when did
//      it come back? An incident that lives only in a chat transcript cannot
//      be learned from.
//
// This module answers all three. Measurements are recorded against named
// objectives, the error budget is computed from them and the burn rate is
// computed from the budget, and an incident is a durable record with a
// hash-chained timeline.
//
// Two rules are deliberate. First, a measurement is a fact about a window,
// not a feeling about the system, so every measurement carries the objective
// it was taken against and the moment it was taken. Second, an incident may
// only be resolved when the signal that caused it is measurably back inside
// its objective: closing an incident on the strength of an operator saying
// so is how an incident comes back three hours later.
const APP = 1163152789, SCHEMA = 1, GENESIS = '0'.repeat(64);
const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sha = v => createHash('sha256').update(v).digest('hex');
const exactScope = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === 2 && label(v.actor) && label(v.tenant);
const titleText = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 128 && !/[\u0000-\u001f]/.test(v);
const SEVERITIES = Object.freeze(['sev1', 'sev2', 'sev3', 'sev4']);

// The service levels.
//
// Every objective names the subsystem it belongs to, the metric it is about,
// the comparator, the target and the window the target applies to. The
// objectives are the contract, so they live in the code rather than in a
// configuration file that could drift from the code that measures them.
export const SLOS = Object.freeze([
  { id: 'mission.success-rate', subsystem: 'mission-runner', metric: 'success_rate', comparator: 'at-least', target: 0.99, windowMs: 86400000, description: 'Reviewed missions that complete without a fatal error' },
  { id: 'queue.dispatch-latency', subsystem: 'objective-queue', metric: 'latency_ms', comparator: 'at-most', target: 4000, windowMs: 86400000, description: 'Time from an approved objective to its dispatch' },
  { id: 'inference.availability', subsystem: 'inference-gateway', metric: 'success_rate', comparator: 'at-least', target: 0.995, windowMs: 3600000, description: 'Model calls that reach a transport and are not refused by a governance rule' },
  { id: 'lease.exclusivity', subsystem: 'hosted-lease', metric: 'success_rate', comparator: 'at-least', target: 1, windowMs: 86400000, description: 'Lease acquisitions that are exclusive' },
  { id: 'audit.integrity', subsystem: 'audit-chain', metric: 'success_rate', comparator: 'at-least', target: 1, windowMs: 86400000, description: 'Audit chains that recompute' },
  { id: 'budget.daily-ceiling', subsystem: 'cost-ledger', metric: 'success_rate', comparator: 'at-least', target: 0.99, windowMs: 86400000, description: 'Model spend that stays inside the daily ceiling' }
]);
const SLO_BY_ID = new Map(SLOS.map(slo => [slo.id, slo]));

export function sloById(id) {
  const slo = SLO_BY_ID.get(id);
  if (!slo) deny('UNKNOWN_SLO');
  return slo;
}

// A measurement is either a success rate, where the value is the fraction of
// successes between zero and one, or a duration in milliseconds. The value
// has to be of the kind the objective declares, because a latency measured
// as a rate is a measurement nobody can act on.
function measurementValid(slo, value, ok) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (slo.metric === 'success_rate') return value >= 0 && value <= 1;
  if (slo.metric === 'latency_ms') return value >= 0 && value <= 86400000;
  return false;
}

export function openObservability(path, { mode = 'offline-rehearsal', scope = { actor: 'local-operator', tenant: 'local' }, clock = Date.now } = {}) {
  if (mode !== 'offline-rehearsal') deny('OBSERVABILITY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_OBSERVABILITY_PATH');
  if (!exactScope(scope)) deny('INVALID_OBSERVABILITY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_OBSERVABILITY_CLOCK');
  try { if (!lstatSync(path).isFile()) deny('INVALID_OBSERVABILITY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('OBSERVABILITY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_OBSERVABILITY_DATABASE');
        db.exec("CREATE TABLE observability_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO observability_meta VALUES(1,0,'" + GENESIS + "'); CREATE TABLE measurements(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,slo_id TEXT NOT NULL,value REAL NOT NULL,ok INTEGER NOT NULL CHECK(ok IN (0,1)),detail TEXT NOT NULL,scope_actor TEXT NOT NULL,scope_tenant TEXT NOT NULL) STRICT; CREATE INDEX measurement_slo_time ON measurements(slo_id,at); CREATE TABLE incidents(id TEXT PRIMARY KEY,title TEXT NOT NULL,severity TEXT NOT NULL CHECK(severity IN ('sev1','sev2','sev3','sev4')),slo_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('declared','acknowledged','mitigated','resolved')),declared_at INTEGER NOT NULL,acknowledged_at INTEGER,mitigated_at INTEGER,resolved_at INTEGER,resolution_measurement_seq INTEGER,scope_actor TEXT NOT NULL,scope_tenant TEXT NOT NULL) STRICT; CREATE INDEX incident_state ON incidents(state,declared_at); CREATE TABLE incident_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,incident_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('declared','acknowledged','noted','mitigated','resolved')),actor TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT; CREATE TRIGGER incident_event_no_update BEFORE UPDATE ON incident_events BEGIN SELECT RAISE(ABORT,'INCIDENT_APPEND_ONLY'); END; CREATE TRIGGER incident_event_no_delete BEFORE DELETE ON incident_events BEGIN SELECT RAISE(ABORT,'INCIDENT_APPEND_ONLY'); END; PRAGMA application_id=1163152789; PRAGMA user_version=1;");
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_OBSERVABILITY_SCHEMA');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('OBSERVABILITY_INTEGRITY_FAILED');
    });
  } catch (e) { db.close(); throw e; }
  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM observability_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER) || t < prev) deny('INVALID_CLOCK');
    db.prepare('UPDATE observability_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendIncidentEvent(incidentId, kind, actor, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM observability_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM incident_events').get().s) + 1;
    const entryHash = sha(['incident-v1', seq, t, incidentId, kind, actor, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO incident_events(seq,at,incident_id,kind,actor,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, incidentId, kind, actor, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE observability_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, kind, entryHash };
  }

  // Record a measurement against a named objective. The objective decides
  // whether the measurement is a pass, so the answer to "are we inside the
  // objective" is never a separate judgement the caller makes.
  function record(sloId, value, { detail = null } = {}) {
    const slo = sloById(sloId);
    if (!measurementValid(slo, value)) deny('INVALID_MEASUREMENT_VALUE');
    return tx(() => {
      const t = now();
      const ok = slo.comparator === 'at-least' ? value >= slo.target : value <= slo.target;
      db.prepare('INSERT INTO measurements(at,slo_id,value,ok,detail,scope_actor,scope_tenant) VALUES(?,?,?,?,?,?,?)')
        .run(t, slo.id, value, ok ? 1 : 0, JSON.stringify(detail ?? null), scope.actor, scope.tenant);
      const seq = db.prepare('SELECT last_insert_rowid() AS s').get().s;
      return { seq, at: t, sloId: slo.id, value, ok, target: slo.target, comparator: slo.comparator };
    });
  }

  // The measurements recorded against one objective.
  //
  // The detail is opt-in. It is a JSON document that may name the writer
  // that produced the measurement, and a caller that wants to audit who
  // wrote what asks for it explicitly rather than being handed a parsed
  // object it never asked for.
  function measurements(sloId, { windowMs, limit = 1000, includeDetail = false } = {}) {
    const slo = sloById(sloId);
    const win = windowMs ?? slo.windowMs;
    if (!integer(win, 1000, 604800000)) deny('INVALID_MEASUREMENT_WINDOW');
    if (!integer(limit, 1, 10000)) deny('INVALID_MEASUREMENT_LIMIT');
    return tx(() => {
      const rows = db.prepare('SELECT seq,at,slo_id,value,ok' + (includeDetail ? ',detail' : '') + ' FROM measurements WHERE slo_id=? AND at>=? ORDER BY at DESC LIMIT ?').all(slo.id, now() - win, limit);
      return rows.map(r => ({ ...r, ok: r.ok === 1, ...(includeDetail ? { detail: parseDetail(r.detail) } : {}) }));
    });
  }

  function parseDetail(serialized) {
    try { return JSON.parse(serialized); } catch { return null; }
  }

  // The objectives this store measures against.
  function objectives() { return SLOS; }

  // The error budget and the burn rate.
  //
  // The budget is the share of measurements that may fail inside the window.
  // The burn rate is how fast that budget is being spent: one is the pace at
  // which the budget lasts exactly as long as the window, anything above one
  // is a pace that will exhaust it early, and anything below one is a pace
  // that replenishes it.
  function budget(sloId, { windowMs } = {}) {
    const slo = sloById(sloId);
    const win = windowMs ?? slo.windowMs;
    if (!integer(win, 1000, 604800000)) deny('INVALID_MEASUREMENT_WINDOW');
    return tx(() => {
      const t = now();
      const rows = db.prepare('SELECT ok FROM measurements WHERE slo_id=? AND at>=?').all(slo.id, t - win);
      const total = rows.length;
      const failed = rows.filter(r => r.ok === 0).length;
      const allowedFailureRate = slo.comparator === 'at-least' ? 1 - slo.target : 0;
      // A latency objective has no failure rate to spend: it is either
      // inside the target or it is not, so its budget is reported as the
      // share of measurements that were inside it.
      const observedFailureRate = total === 0 ? 0 : failed / total;
      const remaining = allowedFailureRate === 0
        ? (total === 0 ? 1 : 1 - observedFailureRate)
        : Math.max(0, Math.min(1, (allowedFailureRate - observedFailureRate) / allowedFailureRate));
      const burnRate = allowedFailureRate === 0
        ? (observedFailureRate > 0 ? Infinity : 0)
        : (observedFailureRate / allowedFailureRate);
      // Freshness is a separate fact from health. The newest measurement is
      // looked up regardless of the window, so an objective that was measured
      // once and never refreshed again is reported as stale rather than as
      // unmeasured or as healthy. A system that stopped reporting used to
      // look exactly like a system that was reporting perfectly.
      const latest = db.prepare('SELECT seq,at FROM measurements WHERE slo_id=? ORDER BY at DESC LIMIT 1').get(slo.id);
      const ageMs = latest ? t - latest.at : null;
      const stale = latest !== undefined && ageMs > win;
      const met = total > 0 && failed === 0 && !stale && (slo.comparator === 'at-least' ? rows.every(r => r.ok === 1) : true);
      return {
        sloId: slo.id,
        subsystem: slo.subsystem,
        target: slo.target,
        comparator: slo.comparator,
        windowMs: win,
        samples: total,
        failed,
        observedFailureRate,
        allowedFailureRate,
        remainingBudget: remaining,
        burnRate,
        latestAt: latest ? latest.at : null,
        ageMs,
        stale,
        state: total === 0 ? (stale ? 'stale' : 'unmeasured') : (failed === 0 ? 'within-objective' : 'breached'),
        met
      };
    });
  }

  // The alert list. An objective with no measurements is not an alert: there
  // is nothing to alert about yet, and a system that alerts on silence is a
  // system nobody reads.
  function alerts({ windowMs, burnRateThreshold = 1 } = {}) {
    if (!Number.isFinite(burnRateThreshold) || burnRateThreshold <= 0) deny('INVALID_BURN_RATE_THRESHOLD');
    const found = [];
    for (const slo of SLOS) {
      const state = budget(slo.id, windowMs ? { windowMs } : {});
      if (state.state === 'unmeasured') continue;
      if (state.state === 'breached' || state.burnRate >= burnRateThreshold) {
        found.push({
          sloId: slo.id,
          subsystem: slo.subsystem,
          severity: state.state === 'breached' ? 'critical' : 'warning',
          reason: state.state === 'breached' ? 'OBJECTIVE_BREACHED' : 'BUDGET_BURNING_TOO_FAST',
          samples: state.samples,
          failed: state.failed,
          burnRate: state.burnRate,
          remainingBudget: state.remainingBudget,
          target: state.target,
          comparator: state.comparator
        });
      }
    }
    return found;
  }

  function incident(id) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    open();
    const row = db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
    if (!row) deny('INCIDENT_NOT_FOUND');
    return row;
  }

  // Declare an incident against an objective. The objective is not optional:
  // an incident with no signal behind it cannot be measured back to health.
  function declare({ title, severity, sloId, actor = scope.actor }) {
    if (!titleText(title)) deny('INVALID_INCIDENT_TITLE');
    if (!SEVERITIES.includes(severity)) deny('INVALID_INCIDENT_SEVERITY');
    if (!label(actor)) deny('INVALID_INCIDENT_ACTOR');
    const slo = sloById(sloId);
    return tx(() => {
      const id = randomUUID();
      const t = now();
      db.prepare("INSERT INTO incidents(id,title,severity,slo_id,state,declared_at,scope_actor,scope_tenant) VALUES(?,?,?,?,'declared',?,?,?)")
        .run(id, title, severity, slo.id, t, actor, scope.tenant);
      appendIncidentEvent(id, 'declared', actor, { title, severity, sloId: slo.id });
      return { id, title, severity, sloId: slo.id, state: 'declared', declaredAt: t };
    });
  }

  function acknowledge(id, { actor = scope.actor } = {}) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    if (!label(actor)) deny('INVALID_INCIDENT_ACTOR');
    return tx(() => {
      const current = incident(id);
      if (current.state !== 'declared') deny('INCIDENT_NOT_ACKNOWLEDGABLE');
      const t = now();
      db.prepare("UPDATE incidents SET state='acknowledged',acknowledged_at=? WHERE id=?").run(t, id);
      appendIncidentEvent(id, 'acknowledged', actor, { previousState: current.state });
      return { id, state: 'acknowledged', acknowledgedAt: t };
    });
  }

  function note(id, detail, { actor = scope.actor } = {}) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    if (!label(actor)) deny('INVALID_INCIDENT_ACTOR');
    if (typeof detail !== 'string' || detail.length === 0 || detail.length > 1024) deny('INVALID_INCIDENT_NOTE');
    return tx(() => {
      const current = incident(id);
      if (current.state === 'resolved') deny('INCIDENT_ALREADY_RESOLVED');
      const event = appendIncidentEvent(id, 'noted', actor, { detail });
      return { id, state: current.state, note: event };
    });
  }

  function mitigate(id, { actor = scope.actor } = {}) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    if (!label(actor)) deny('INVALID_INCIDENT_ACTOR');
    return tx(() => {
      const current = incident(id);
      if (current.state !== 'declared' && current.state !== 'acknowledged') deny('INCIDENT_NOT_MITIGATABLE');
      const t = now();
      db.prepare("UPDATE incidents SET state='mitigated',mitigated_at=? WHERE id=?").run(t, id);
      appendIncidentEvent(id, 'mitigated', actor, { previousState: current.state });
      return { id, state: 'mitigated', mitigatedAt: t };
    });
  }

  // Resolve an incident only when the objective it was declared against is
  // measurably back inside its target. The measurement that proves it is
  // named on the incident, so the claim can be checked later.
  function resolve(id, { actor = scope.actor, measurementSeq = null } = {}) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    if (!label(actor)) deny('INVALID_INCIDENT_ACTOR');
    return tx(() => {
      const current = incident(id);
      if (current.state === 'resolved') deny('INCIDENT_ALREADY_RESOLVED');
      if (current.state === 'declared') deny('INCIDENT_NOT_ACKNOWLEDGED');
      const slo = sloById(current.slo_id);
      const win = slo.windowMs;
      const latest = db.prepare('SELECT seq,at,value,ok FROM measurements WHERE slo_id=? ORDER BY at DESC LIMIT 1').get(slo.id);
      if (!latest) deny('INCIDENT_RESOLUTION_UNVERIFIED');
      // A measurement that has aged out of the window is not evidence that
      // the objective is healthy now. Closing an incident on a stale signal
      // is how an incident comes back three hours later.
      if (latest.at < now() - win) deny('INCIDENT_RESOLUTION_STALE');
      const withinObjective = slo.comparator === 'at-least' ? latest.ok === 1 : latest.value <= slo.target;
      if (!withinObjective) deny('INCIDENT_RESOLUTION_UNVERIFIED');
      if (measurementSeq !== null && measurementSeq !== latest.seq) deny('INCIDENT_RESOLUTION_UNVERIFIED');
      const t = now();
      db.prepare("UPDATE incidents SET state='resolved',resolved_at=?,resolution_measurement_seq=? WHERE id=?").run(t, latest.seq, id);
      appendIncidentEvent(id, 'resolved', actor, { measurementSeq: latest.seq, value: latest.value, target: slo.target });
      return { id, state: 'resolved', resolvedAt: t, measurementSeq: latest.seq };
    });
  }

  function incidents({ state = null, limit = 100 } = {}) {
    if (state !== null && !['declared', 'acknowledged', 'mitigated', 'resolved'].includes(state)) deny('INVALID_INCIDENT_STATE');
    if (!integer(limit, 1, 1000)) deny('INVALID_INCIDENT_LIMIT');
    return tx(() => {
      const rows = state === null
        ? db.prepare('SELECT * FROM incidents ORDER BY declared_at DESC LIMIT ?').all(limit)
        : db.prepare('SELECT * FROM incidents WHERE state=? ORDER BY declared_at DESC LIMIT ?').all(state, limit);
      return rows;
    });
  }

  function timeline(id, { limit = 500 } = {}) {
    if (!label(id)) deny('INVALID_INCIDENT_ID');
    if (!integer(limit, 1, 2000)) deny('INVALID_INCIDENT_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,incident_id,kind,actor,detail,entry_hash,prev_hash FROM incident_events WHERE incident_id=? ORDER BY seq').all(id).map(e => ({ ...e, detail: JSON.parse(e.detail) })));
  }

  // Recompute the whole incident timeline. Verification fails closed at the
  // first broken payload digest, broken link or broken head.
  function verify() {
    const rows = db.prepare('SELECT * FROM incident_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of rows) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: rows.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: rows.length };
      const expected = sha(['incident-v1', e.seq, e.at, e.incident_id, e.kind, e.actor, e.payload_hash, e.prev_hash].join('\u0000'));
      if (expected !== e.entry_hash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: rows.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM observability_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: rows.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: rows.length };
    return { valid: true, brokenAt: null, reason: null, entries: rows.length, headHash: prev };
  }

  // The operator's view: every objective, what it says right now, and what
  // is on fire. It is one call, because the first thing an operator does in
  // an incident is look for a single screen.
  function report({ windowMs, burnRateThreshold = 1 } = {}) {
    const objectives = SLOS.map(slo => budget(slo.id, windowMs ? { windowMs } : {}));
    return {
      schema: 'eternyx-observability-v1',
      at: clock(),
      scope: { actor: scope.actor, tenant: scope.tenant },
      objectives,
      alerts: alerts({ windowMs, burnRateThreshold }),
      // A stale objective is not an alert: nothing is burning, the signal has
      // simply gone quiet. It is on the screen anyway, because an objective
      // that stopped reporting must not be mistaken for one that is healthy.
      stale: objectives.filter(objective => objective.state === 'stale').map(objective => ({ sloId: objective.sloId, latestAt: objective.latestAt, ageMs: objective.ageMs })),
      incidents: incidents({ limit: 20 }),
      chain: verify()
    };
  }

  function close() { if (closed) return; db.close(); closed = true; }
  return Object.freeze({ record, measurements, objectives, budget, alerts, declare, acknowledge, note, mitigate, resolve, incident, incidents, timeline, verify, report, close });
}
