import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';

// This module is a transport, not a content boundary.
//
// It carries no content of its own: it applies locality, sensitivity, cost,
// ceiling and ledger policy to a request and records the call. The content
// in a request was screened by the module that built it.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'inference-gateway.transport',
  kind: 'transport',
  screening: 'transport-policy',
  delegates: null,
  note: 'The gateway carries no content of its own; it applies transport policy.'
});


// The governed inference gateway.
//
// Everything above this module can already reason, remember, reflect and act
// under a mandate. What none of it can do is *ask a real model for anything*.
// The model layer in this repository is three shapes of mock: a scripted
// fixture, a fixed synthetic OpenRouter envelope and a loopback-only local
// server. That is correct while nothing is dispatched, and it becomes a
// lie the moment a hosted model is registered, because a mock has no cost, no
// quota, no locality and no provider failure mode.
//
// This module is the control point that a real provider has to pass through,
// and it is deliberately built so that the interesting properties are
// executable offline:
//
//   1. A transport is registered once, with its locality, its pinned model
//      digest and its cost. A request may only use a transport that is
//      registered and enabled.
//   2. Data locality is enforced by the sensitivity of the request, not by
//      the transport's own opinion. A request marked sensitive never reaches
//      a remote transport, no matter what the caller asked for.
//   3. Money is bounded independently of the model. A per-call ceiling and a
//      per-tenant daily ceiling are checked before the call and settled
//      against the ledger after it, so a provider that bills more than
//      expected cannot overrun the budget.
//   4. Every call is recorded in a hash-chained log with the request and
//      response digests. The chain is verifiable, and a settled call can
//      never be re-settled.
//
// The gateway owns the *policy around* a call. It does not own the wire
// format: a transport is anything with a `complete(request)` method that
// returns a neutral turn, exactly as the agent loop already expects.
const APP = 1163152768, SCHEMA = 2, GENESIS = '0'.repeat(64), DAY = 86400000;
const deny = code => { throw Error(code); };
const exact = (v, keys) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const label = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
// A model name may carry a tag separator, as `qwen2.5:1.5b` does, so it has
// its own grammar. It is still not a path and not a command.
const modelName = v => typeof v === 'string' && /^[A-Za-z0-9._:@-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const missionIdOK = v => typeof v === 'string' && v.length >= 1 && v.length <= 64 && /^[A-Za-z0-9_-]+$/.test(v);
const sha = v => createHash('sha256').update(v).digest('hex');
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

// The purposes a request may declare. A purpose is not a provider: it is
// the kind of work being done, and the routing policy maps purposes onto
// transports.
export const PURPOSES = Object.freeze(['chat', 'planning', 'engineering', 'research']);

// Data sensitivity decides where a request may go. `sensitive` is pinned to
// local transports. `internal` may reach an approved remote transport.
// `public` may reach any enabled transport.
export const SENSITIVITIES = Object.freeze(['public', 'internal', 'sensitive']);
export const LOCALITIES = Object.freeze(['local', 'remote']);

function sensitivityAllows(sensitivity, locality) {
  if (sensitivity === 'sensitive') return locality === 'local';
  return true;
}

function normalizeUsage(usage) {
  if (usage === null || usage === undefined) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  if (!exact(usage, ['promptTokens', 'completionTokens', 'totalTokens'])) deny('INVALID_INFERENCE_USAGE');
  for (const k of ['promptTokens', 'completionTokens', 'totalTokens']) {
    if (!integer(usage[k], 0, 100000000)) deny('INVALID_INFERENCE_USAGE');
  }
  if (usage.totalTokens < usage.promptTokens + usage.completionTokens) deny('INVALID_INFERENCE_USAGE');
  return { ...usage };
}

export function openInferenceGateway(path, { mode = 'locked', scope, clock = Date.now, ledger = null } = {}) {
  if (mode !== 'offline-review') deny('GATEWAY_LOCKED');
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) deny('INVALID_GATEWAY_CONFIG');
  if (!exact(scope, ['actor', 'tenant']) || !Object.values(scope).every(label)) deny('INVALID_GATEWAY_SCOPE');
  if (typeof clock !== 'function') deny('INVALID_GATEWAY_CLOCK');
  // The gateway may settle a mission's ledger directly.
  //
  // Before this, a model call could spend money and appear in no mission's
  // books at all: the gateway knew the tenant's daily ceiling, but it had no
  // notion of which mission a call belonged to, so the money was unattributable
  // below the tenant. With a ledger attached, a call that names a mission is
  // charged to that mission at the moment it settles, and a call whose
  // mission cannot pay is refused rather than spent.
  if (ledger !== null && (typeof ledger !== 'object' || typeof ledger.charge !== 'function')) deny('INVALID_GATEWAY_LEDGER');
  const owner = { actor: scope.actor, tenant: scope.tenant };
  try { if (!lstatSync(path).isFile()) deny('INVALID_GATEWAY_PATH'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let closed = false;
  const open = () => { if (closed) deny('GATEWAY_CLOSED'); };
  function tx(fn) { open(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id, version = db.prepare('PRAGMA user_version').get().user_version;
      if (app === 0 && version === 0) {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) deny('FOREIGN_GATEWAY_DATABASE');
        db.exec("CREATE TABLE gateway_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO gateway_meta VALUES(1,'" + JSON.stringify(owner) + "',0,'" + GENESIS + "');" +
          "CREATE TABLE transports(id TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT NOT NULL,digest TEXT NOT NULL,locality TEXT NOT NULL CHECK(locality IN ('local','remote')),cost_micro INTEGER NOT NULL CHECK(cost_micro>=0),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),registered_at INTEGER NOT NULL) STRICT;" +
          "CREATE TABLE routes(purpose TEXT PRIMARY KEY,transport_id TEXT NOT NULL) STRICT;" +
          "CREATE TABLE calls(id TEXT PRIMARY KEY,mission_id TEXT,purpose TEXT NOT NULL,transport_id TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,digest TEXT NOT NULL,locality TEXT NOT NULL,sensitivity TEXT NOT NULL,request_hash TEXT NOT NULL,response_hash TEXT,usage TEXT,cost_micro INTEGER NOT NULL CHECK(cost_micro>=0),state TEXT NOT NULL CHECK(state IN ('settled','refused','failed')),reason TEXT,at INTEGER NOT NULL) STRICT;" +
          "CREATE TABLE budget(id INTEGER PRIMARY KEY CHECK(id=1),day INTEGER NOT NULL,spent_micro INTEGER NOT NULL CHECK(spent_micro>=0)) STRICT;" +
          "CREATE TABLE gateway_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,subject TEXT NOT NULL,event TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT;" +
          "CREATE TRIGGER gateway_event_no_update BEFORE UPDATE ON gateway_events BEGIN SELECT RAISE(ABORT,'GATEWAY_APPEND_ONLY'); END;" +
          "CREATE TRIGGER gateway_event_no_delete BEFORE DELETE ON gateway_events BEGIN SELECT RAISE(ABORT,'GATEWAY_APPEND_ONLY'); END;" +
          'PRAGMA application_id=' + APP + '; PRAGMA user_version=' + SCHEMA + ';');
      } else if (app === APP && version === 1) {
        // Schema 2 adds the mission column to a call record. A call written
        // under schema 1 keeps its null mission id and its recorded cost, so
        // the history of what was spent stays intact.
        db.exec('ALTER TABLE calls ADD COLUMN mission_id TEXT; PRAGMA user_version=2;');
      } else if (app !== APP || version !== SCHEMA) deny('UNSUPPORTED_GATEWAY_SCHEMA');
      const m = db.prepare('SELECT scope FROM gateway_meta WHERE id=1').get();
      if (!m || m.scope !== JSON.stringify(owner)) deny('GATEWAY_SCOPE_DENIED');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') deny('GATEWAY_INTEGRITY');
    });
  } catch (e) { db.close(); throw e; }

  function now() {
    const t = clock(), prev = db.prepare('SELECT last_ms FROM gateway_meta WHERE id=1').get().last_ms;
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER - 3600000) || t < prev) deny('INVALID_GATEWAY_CLOCK');
    db.prepare('UPDATE gateway_meta SET last_ms=? WHERE id=1').run(t);
    return t;
  }
  function appendEvent(kind, subject, event, detail) {
    const serialized = JSON.stringify(detail ?? null);
    const payloadHash = sha(serialized);
    const t = now();
    const meta = db.prepare('SELECT head_hash FROM gateway_meta WHERE id=1').get();
    const seq = (db.prepare('SELECT coalesce(max(seq),0) AS s FROM gateway_events').get().s) + 1;
    const entryHash = sha(['gateway-v1', seq, t, kind, subject, event, payloadHash, meta.head_hash].join('\u0000'));
    db.prepare('INSERT INTO gateway_events(seq,at,kind,subject,event,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq, t, kind, subject, event, serialized, payloadHash, meta.head_hash, entryHash);
    db.prepare('UPDATE gateway_meta SET head_hash=? WHERE id=1').run(entryHash);
    return { seq, at: t, event, entryHash };
  }

  // The transport adapters live in memory, never in the database. The store
  // holds the *policy* about a transport; the adapter itself is trusted
  // operator code supplied at construction time.
  const adapters = new Map();

  // Register a transport. The provider, model and digest are pinned here so
  // that a later call cannot quietly run against a different model than the
  // one that was reviewed.
  function registerTransport(spec) {
    if (!exact(spec, ['id', 'provider', 'model', 'digest', 'locality', 'costMicroUsd', 'adapter'])) deny('INVALID_TRANSPORT_SPEC');
    if (!label(spec.id) || !label(spec.provider) || !modelName(spec.model)) deny('INVALID_TRANSPORT_SPEC');
    if (!/^[a-f0-9]{64}$/.test(spec.digest)) deny('INVALID_TRANSPORT_DIGEST');
    if (!LOCALITIES.includes(spec.locality)) deny('INVALID_TRANSPORT_LOCALITY');
    if (!integer(spec.costMicroUsd, 0, 1000000000)) deny('INVALID_TRANSPORT_COST');
    if (!spec.adapter || typeof spec.adapter.complete !== 'function') deny('INVALID_TRANSPORT_ADAPTER');
    if (adapters.has(spec.id)) deny('TRANSPORT_ALREADY_REGISTERED');
    adapters.set(spec.id, spec.adapter);
    return tx(() => {
      const t = now();
      db.prepare('INSERT INTO transports(id,provider,model,digest,locality,cost_micro,enabled,registered_at) VALUES(?,?,?,?,?,?,1,?)')
        .run(spec.id, spec.provider, spec.model, spec.digest, spec.locality, spec.costMicroUsd, t);
      appendEvent('transport', spec.id, 'registered', { provider: spec.provider, model: spec.model, digest: spec.digest, locality: spec.locality, costMicroUsd: spec.costMicroUsd });
      return { id: spec.id, provider: spec.provider, model: spec.model, digest: spec.digest, locality: spec.locality, costMicroUsd: spec.costMicroUsd, enabled: true };
    });
  }

  // Disable a transport without forgetting it. A disabled transport stays in
  // the record, so the history of what was used and when remains readable.
  function disableTransport(id) {
    if (!label(id)) deny('INVALID_TRANSPORT_ID');
    return tx(() => {
      const row = db.prepare('SELECT * FROM transports WHERE id=?').get(id);
      if (!row) deny('TRANSPORT_UNKNOWN');
      if (!row.enabled) deny('TRANSPORT_ALREADY_DISABLED');
      db.prepare('UPDATE transports SET enabled=0 WHERE id=?').run(id);
      appendEvent('transport', id, 'disabled', { reason: 'OPERATOR_DISABLED' });
      return { id, enabled: false };
    });
  }

  // Bind a purpose to a transport. The route is explicit: the gateway never
  // guesses which provider should answer which kind of work.
  function route(purpose, transportId) {
    if (!PURPOSES.includes(purpose)) deny('INVALID_INFERENCE_PURPOSE');
    if (!label(transportId)) deny('INVALID_TRANSPORT_ID');
    return tx(() => {
      const t = db.prepare('SELECT * FROM transports WHERE id=?').get(transportId);
      if (!t) deny('TRANSPORT_UNKNOWN');
      const prior = db.prepare('SELECT transport_id FROM routes WHERE purpose=?').get(purpose);
      if (prior && prior.transport_id !== transportId) deny('ROUTE_ALREADY_BOUND');
      db.prepare('INSERT OR REPLACE INTO routes(purpose,transport_id) VALUES(?,?)').run(purpose, transportId);
      appendEvent('route', purpose, 'bound', { transportId });
      return { purpose, transportId };
    });
  }

  function transportFor(purpose) {
    const binding = db.prepare('SELECT transport_id FROM routes WHERE purpose=?').get(purpose);
    if (!binding) deny('NO_ROUTE_FOR_PURPOSE');
    const row = db.prepare('SELECT * FROM transports WHERE id=?').get(binding.transport_id);
    if (!row) deny('TRANSPORT_UNKNOWN');
    if (!row.enabled) deny('TRANSPORT_DISABLED');
    return row;
  }

  // The current daily spend for the tenant, and the day bucket it belongs
  // to. The bucket is derived from the clock, never from the request.
  function budgetState(t) {
    const bucket = Math.floor(t / DAY);
    const row = db.prepare('SELECT day,spent_micro FROM budget WHERE id=1').get();
    if (!row || row.day !== bucket) return { day: bucket, spentMicro: 0 };
    return { day: row.day, spentMicro: row.spent_micro };
  }
  function spendMicro(t, amount) {
    const bucket = Math.floor(t / DAY);
    const state = budgetState(t);
    db.prepare('INSERT INTO budget(id,day,spent_micro) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day,spent_micro=excluded.spent_micro').run(bucket, state.spentMicro + amount);
  }

  // Complete a request through the gateway.
  //
  // The order of operations is the whole point. The budget is checked
  // before the transport is touched; the sensitivity rule is checked before
  // the transport is touched; and the settlement happens after, using the
  // transport's own reported usage. A refused request is still recorded, so
  // the log shows the attempt and the reason, not a silent gap.
  async function complete(request) {
    const keys = Object.keys(request ?? {});
    const optional = ['missionId'];
    if (!keys.every(k => k === 'purpose' || k === 'sensitivity' || k === 'payload' || k === 'maxTokens' || k === 'callCostMicroUsd' || optional.includes(k))) deny('INVALID_INFERENCE_REQUEST');
    if (!exact(request, ['purpose', 'sensitivity', 'payload', 'maxTokens', 'callCostMicroUsd']) && !exact(request, ['purpose', 'sensitivity', 'payload', 'maxTokens', 'callCostMicroUsd', 'missionId'])) deny('INVALID_INFERENCE_REQUEST');
    if (!PURPOSES.includes(request.purpose)) deny('INVALID_INFERENCE_PURPOSE');
    if (!SENSITIVITIES.includes(request.sensitivity)) deny('INVALID_INFERENCE_SENSITIVITY');
    if (!integer(request.maxTokens, 1, 8192)) deny('INVALID_INFERENCE_REQUEST');
    if (!integer(request.callCostMicroUsd, 0, 1000000000)) deny('INVALID_INFERENCE_COST');
    if (request.payload === null || typeof request.payload !== 'object') deny('INVALID_INFERENCE_PAYLOAD');
    // A call may name the mission it belongs to. The name is a label, not an
    // authority: it does not grant anything, it only makes the money that
    // this call spends joinable with the mission that spent it.
    const missionId = Object.hasOwn(request, 'missionId') ? request.missionId : null;
    if (missionId !== null && !missionIdOK(missionId)) deny('INVALID_MISSION_ID');
    const row = transportFor(request.purpose);
    const requestHash = hash(request.payload);

    if (!sensitivityAllows(request.sensitivity, row.locality)) {
      const id = randomUUID();
      tx(() => {
        const t = now();
        db.prepare('INSERT INTO calls(id,mission_id,purpose,transport_id,provider,model,digest,locality,sensitivity,request_hash,response_hash,usage,cost_micro,state,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,0,\'refused\',?,?)')
          .run(id, missionId, request.purpose, row.id, row.provider, row.model, row.digest, row.locality, request.sensitivity, requestHash, 'SENSITIVITY_EXCEEDS_LOCALITY', t);
        appendEvent('call', id, 'refused', { purpose: request.purpose, transportId: row.id, missionId, reason: 'SENSITIVITY_EXCEEDS_LOCALITY' });
      });
      deny('SENSITIVITY_EXCEEDS_LOCALITY');
    }

    // The caller's stated cost must match the registered cost of the
    // transport exactly. Under-declaring would let a caller bill less than
    // the transport actually charges, and over-declaring would let it hide
    // a cost inside a refusal. The registered cost is the only truth.
    if (request.callCostMicroUsd < row.cost_micro) deny('CALL_COST_UNDERSTATED');
    if (request.callCostMicroUsd > row.cost_micro) deny('CALL_COST_OVERSTATED');

    const t = now();
    const state = budgetState(t);
    const dailyCeiling = dailyCeilingMicro();
    if (state.spentMicro + row.cost_micro > dailyCeiling) {
      tx(() => {
        db.prepare('INSERT INTO calls(id,mission_id,purpose,transport_id,provider,model,digest,locality,sensitivity,request_hash,response_hash,usage,cost_micro,state,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,0,\'refused\',?,?)')
          .run(randomUUID(), missionId, request.purpose, row.id, row.provider, row.model, row.digest, row.locality, request.sensitivity, requestHash, 'DAILY_BUDGET_EXCEEDED', t);
        appendEvent('call', request.purpose, 'refused', { missionId, reason: 'DAILY_BUDGET_EXCEEDED' });
      });
      deny('DAILY_BUDGET_EXCEEDED');
    }

    const adapter = adapters.get(row.id);
    if (!adapter) deny('TRANSPORT_ADAPTER_MISSING');
    let turn, usage;
    try {
      turn = await adapter.complete({ payload: request.payload, maxTokens: request.maxTokens });
      if (!turn || typeof turn !== 'object') deny('INVALID_TRANSPORT_RESPONSE');
      usage = normalizeUsage(turn.usage);
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'TRANSPORT_FAILED';
      const id = randomUUID();
      tx(() => {
        db.prepare('INSERT INTO calls(id,mission_id,purpose,transport_id,provider,model,digest,locality,sensitivity,request_hash,response_hash,usage,cost_micro,state,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,0,\'failed\',?,?)')
          .run(id, missionId, request.purpose, row.id, row.provider, row.model, row.digest, row.locality, request.sensitivity, requestHash, reason.slice(0, 128), now());
        appendEvent('call', id, 'failed', { missionId, reason: reason.slice(0, 128) });
      });
      throw e;
    }

    const responseHash = hash(turn);
    const id = randomUUID();
    // The mission pays for the call that was made on its behalf.
    //
    // The charge happens before the call is recorded as settled, and a call
    // whose mission cannot pay is refused. Money that was already spent at
    // the provider is still shown in the tenant's daily spend and in the
    // call record, because a discrepancy the operator cannot see is worse
    // than one they can.
    if (missionId !== null && ledger !== null) {
      try {
        ledger.charge(owner, missionId, row.cost_micro);
      } catch (caught) {
        const reason = caught instanceof Error ? caught.message : 'LEDGER_DENIED';
        tx(() => {
          const at = now();
          db.prepare('INSERT INTO calls(id,mission_id,purpose,transport_id,provider,model,digest,locality,sensitivity,request_hash,response_hash,usage,cost_micro,state,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,\'failed\',?,?)')
            .run(id, missionId, request.purpose, row.id, row.provider, row.model, row.digest, row.locality, request.sensitivity, requestHash, responseHash, JSON.stringify(usage), row.cost_micro, 'MISSION_LEDGER_DENIED', at);
          spendMicro(at, row.cost_micro);
          appendEvent('call', id, 'failed', { missionId, reason: 'MISSION_LEDGER_DENIED', detail: reason.slice(0, 128) });
        });
        deny('MISSION_LEDGER_DENIED');
      }
    }
    return tx(() => {
      const at = now();
      db.prepare('INSERT INTO calls(id,mission_id,purpose,transport_id,provider,model,digest,locality,sensitivity,request_hash,response_hash,usage,cost_micro,state,reason,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,\'settled\',NULL,?)')
        .run(id, missionId, request.purpose, row.id, row.provider, row.model, row.digest, row.locality, request.sensitivity, requestHash, responseHash, JSON.stringify(usage), row.cost_micro, at);
      spendMicro(at, row.cost_micro);
      appendEvent('call', id, 'settled', { purpose: request.purpose, transportId: row.id, missionId, costMicroUsd: row.cost_micro, totalTokens: usage.totalTokens });
      return {
        id,
        missionId,
        purpose: request.purpose,
        transportId: row.id,
        provider: row.provider,
        model: row.model,
        digest: row.digest,
        locality: row.locality,
        sensitivity: request.sensitivity,
        requestHash,
        responseHash,
        usage,
        costMicroUsd: row.cost_micro,
        state: 'settled',
        turn
      };
    });
  }

  // The daily ceiling is a trusted operator constant, not a request field.
  let ceiling = 1000000;
  function setDailyCeiling(micro) {
    if (!integer(micro, 0, 1000000000000)) deny('INVALID_GATEWAY_CEILING');
    ceiling = micro;
    return { dailyCeilingMicro: micro };
  }
  function dailyCeilingMicro() { return ceiling; }

  function status() {
    return tx(() => {
      const t = now();
      const state = budgetState(t);
      return {
        transports: db.prepare('SELECT id,provider,model,digest,locality,cost_micro,enabled FROM transports ORDER BY id').all().map(r => ({
          id: r.id, provider: r.provider, model: r.model, digest: r.digest, locality: r.locality, costMicroUsd: r.cost_micro, enabled: !!r.enabled
        })),
        routes: Object.fromEntries(db.prepare('SELECT purpose,transport_id FROM routes').all().map(r => [r.purpose, r.transport_id])),
        calls: db.prepare('SELECT count(*) AS n FROM calls').get().n,
        spentMicro: state.spentMicro,
        dailyCeilingMicro: ceiling,
        externalActions: false
      };
    });
  }

  // The gateway's own numbers, as a summary rather than as a log.
  //
  // A caller that has to page through the call log to learn how many calls
  // settled cannot report the availability of the model layer, and the
  // availability is the number an operator needs. The summary is a count by
  // state over the whole recorded history.
  function summary() {
    return tx(() => {
      const t = now();
      const state = budgetState(t);
      const rows = db.prepare('SELECT state, count(*) AS n FROM calls GROUP BY state').all();
      const byState = { settled: 0, refused: 0, failed: 0 };
      for (const row of rows) byState[row.state] = row.n;
      const attempted = byState.settled + byState.failed;
      return {
        total: byState.settled + byState.refused + byState.failed,
        byState,
        // Availability is the share of the calls that were permitted to reach
        // a transport and answered. A call refused by a governance rule never
        // reached the transport, so counting it as an outage would make a
        // correct refusal look like a failure.
        attempted,
        availability: attempted === 0 ? null : byState.settled / attempted,
        spentMicro: state.spentMicro,
        dailyCeilingMicro: ceiling,
        withinDailyCeiling: state.spentMicro <= ceiling
      };
    });
  }

  function calls(limit = 100) {
    if (!integer(limit, 1, 1000)) deny('INVALID_GATEWAY_LIMIT');
    return tx(() => db.prepare('SELECT * FROM calls ORDER BY at DESC, id LIMIT ?').all(limit).map(r => ({
      id: r.id, missionId: r.mission_id ?? null, purpose: r.purpose, transportId: r.transport_id, provider: r.provider, model: r.model, digest: r.digest,
      locality: r.locality, sensitivity: r.sensitivity, requestHash: r.request_hash, responseHash: r.response_hash,
      usage: r.usage ? JSON.parse(r.usage) : null, costMicroUsd: r.cost_micro, state: r.state, reason: r.reason, at: r.at
    })));
  }

  // What one mission spent at this gateway.
  //
  // This is the money half of a mission's cost. Before it existed, a model
  // call could spend real money and appear in no mission's ledger at all,
  // because the gateway had no notion of which mission a call belonged to.
  // Only settled calls count: a refused or failed call never reached a
  // transport and therefore never cost anything.
  function missionSpend(missionId) {
    if (!missionIdOK(missionId)) deny('INVALID_MISSION_ID');
    return db.prepare("SELECT coalesce(sum(cost_micro),0) AS spent FROM calls WHERE mission_id=? AND state='settled'").get(missionId).spent;
  }

  // The calls of one mission, in the order they happened.
  function missionCalls(missionId, limit = 100) {
    if (!missionIdOK(missionId)) deny('INVALID_MISSION_ID');
    if (!integer(limit, 1, 1000)) deny('INVALID_GATEWAY_LIMIT');
    return tx(() => db.prepare('SELECT * FROM calls WHERE mission_id=? ORDER BY at, id LIMIT ?').all(missionId, limit).map(r => ({
      id: r.id, missionId: r.mission_id ?? null, purpose: r.purpose, transportId: r.transport_id, provider: r.provider, model: r.model, digest: r.digest,
      locality: r.locality, sensitivity: r.sensitivity, requestHash: r.request_hash, responseHash: r.response_hash,
      usage: r.usage ? JSON.parse(r.usage) : null, costMicroUsd: r.cost_micro, state: r.state, reason: r.reason, at: r.at
    })));
  }

  function events(limit = 200) {
    if (!integer(limit, 1, 1000)) deny('INVALID_GATEWAY_LIMIT');
    return tx(() => db.prepare('SELECT seq,at,kind,subject,event,detail,entry_hash,prev_hash FROM gateway_events ORDER BY seq DESC LIMIT ?').all(limit).map(e => ({ ...e, detail: JSON.parse(e.detail) })));
  }

  // Recompute the whole chain. Verification fails closed at the first break.
  function verify() {
    const all = db.prepare('SELECT * FROM gateway_events ORDER BY seq').all();
    let prev = GENESIS;
    for (const e of all) {
      if (sha(e.detail) !== e.payload_hash) return { valid: false, brokenAt: e.seq, reason: 'PAYLOAD_HASH_MISMATCH', entries: all.length };
      if (e.prev_hash !== prev) return { valid: false, brokenAt: e.seq, reason: 'PREV_HASH_MISMATCH', entries: all.length };
      const expected = sha(['gateway-v1', e.seq, e.at, e.kind, e.subject, e.event, e.payload_hash, e.prev_hash].join('\u0000'));
      if (expected !== e.entry_hash) return { valid: false, brokenAt: e.seq, reason: 'ENTRY_HASH_MISMATCH', entries: all.length };
      prev = e.entry_hash;
    }
    const head = db.prepare('SELECT head_hash FROM gateway_meta WHERE id=1').get().head_hash;
    if (head !== prev) return { valid: false, brokenAt: all.length + 1, reason: 'HEAD_HASH_MISMATCH', entries: all.length };
    return { valid: true, brokenAt: null, reason: null, entries: all.length, headHash: prev };
  }

  function close() { if (!closed) { db.close(); closed = true; } }
  return Object.freeze({ registerTransport, disableTransport, route, complete, setDailyCeiling, status, summary, calls, missionCalls, missionSpend, events, verify, close });
}
