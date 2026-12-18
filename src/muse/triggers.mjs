import { createHash } from 'node:crypto';

// Proactive re-engagement: triggers that open a thread and start a run.
//
// A Muse-class agent does not only answer when spoken to. It notices that a
// schedule is due, that a thread has been waiting too long, that an event
// arrived, and it re-engages on its own. That is also the most dangerous
// thing in the platform: a run nobody asked for can act.
//
// The safety rule here is narrow and mechanical:
//
//   An unattended run may never cause a side effect.
//
// It holds in two independent layers.
//
//   1. Trigger level. A trigger that declares `mode: 'write'` may not even
//      open a thread unless an operator registered a reviewed mandate for it
//      (`registerMandate`, with a grant time and an expiry). Without one the
//      trigger is skipped and the skip is recorded. A trigger is operator
//      configuration: a plan cannot create one, change its mode or widen its
//      mandate.
//
//   2. Step level. Even with a mandate, the plan's write capability still has
//      to sit immediately after an approval that a human granted with the
//      typed confirmation (`APPROVE <approvalId>`). An unattended run has no
//      such grant, so the write fails with `WRITE_REQUIRES_APPROVAL` before
//      the handler runs, or the run pauses at the approval and waits for an
//      operator to resume it.
//
// The mandate here is a local reviewer record, not the spine's signed grant:
// it is unsigned, in-process and lost on restart. Losing it is the safe
// direction — a write trigger simply stops firing until an operator registers
// it again.
//
// Triggers are deterministic. A schedule trigger's thread id carries the time
// bucket, an event trigger's carries the event sequence and a stale trigger's
// carries the stale thread, so a trigger cannot open the same thread twice and
// a restart in the same bucket does not fork the history.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && v.isWellFormed() && !v.includes('\0');
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const scopeOK = v => exact(v, ['actor', 'tenant']) && label(v.actor) && label(v.tenant);
const sha = v => createHash('sha256').update(v).digest('hex');

export const TRIGGER_KINDS = Object.freeze(['schedule', 'stale', 'event']);
export const TRIGGER_MODES = Object.freeze(['read', 'write']);
export const MAX_TRIGGERS = 16;
export const MAX_FIRED = 256;
export const MAX_PER_FIRE = 8;

const STALE_STATUSES = Object.freeze(['open', 'waiting']);

// A thread id is a label, so a composed id that would be too long is replaced
// by a prefix and a digest of the whole thing. The digest keeps it unique and
// keeps the charset valid.
function clipId(value) {
  if (value.length <= 64) return value;
  return value.slice(0, 55) + '-' + sha(value).slice(0, 8);
}

// Validate an operator-supplied trigger. The shape is closed per kind, so a
// trigger cannot carry an extra field that changes what it does.
export function defineTrigger(spec) {
  if (!record(spec)) deny('INVALID_TRIGGER');
  const kind = spec.kind;
  if (!TRIGGER_KINDS.includes(kind)) deny('INVALID_TRIGGER');
  const mode = spec.mode === undefined ? 'read' : spec.mode;
  if (!TRIGGER_MODES.includes(mode)) deny('INVALID_TRIGGER');
  if (!label(spec.id) || !text(spec.title, 200) || !text(spec.objective, 2000)) deny('INVALID_TRIGGER');
  const base = { id: spec.id, kind, title: spec.title.trim(), objective: spec.objective.trim(), mode };
  if (kind === 'schedule') {
    if (!exact(spec, ['id', 'kind', 'everyMs', 'title', 'objective', 'mode'])) deny('INVALID_TRIGGER');
    if (!integer(spec.everyMs, 1000, 86400000)) deny('INVALID_TRIGGER');
    return Object.freeze({ ...base, everyMs: spec.everyMs });
  }
  if (kind === 'stale') {
    if (!exact(spec, ['id', 'kind', 'ageMs', 'statuses', 'title', 'objective', 'mode'])) deny('INVALID_TRIGGER');
    if (!integer(spec.ageMs, 1000, 2592000000)) deny('INVALID_TRIGGER');
    if (!Array.isArray(spec.statuses) || spec.statuses.length < 1 || spec.statuses.length > STALE_STATUSES.length) deny('INVALID_TRIGGER');
    if (!spec.statuses.every(s => STALE_STATUSES.includes(s)) || new Set(spec.statuses).size !== spec.statuses.length) deny('INVALID_TRIGGER');
    return Object.freeze({ ...base, ageMs: spec.ageMs, statuses: Object.freeze([...spec.statuses]) });
  }
  if (!exact(spec, ['id', 'kind', 'event', 'title', 'objective', 'mode'])) deny('INVALID_TRIGGER');
  if (!label(spec.event)) deny('INVALID_TRIGGER');
  return Object.freeze({ ...base, event: spec.event });
}

// The engine that owns the triggers of one scope.
//
// `muse` is the orchestrator (`start`, `run`, `status`), `store` is the thread
// store (`threads`, `appendTurn`). The engine never writes to a thread by
// itself: it opens one, records that a trigger engaged it, and then the
// orchestrator runs the loop exactly as it would for a user's own goal.
export function openTriggerEngine({ triggers, muse, store, scope, clock = Date.now } = {}) {
  if (!Array.isArray(triggers) || triggers.length < 1 || triggers.length > MAX_TRIGGERS) deny('INVALID_TRIGGER_CONFIG');
  if (muse === null || typeof muse !== 'object') deny('INVALID_TRIGGER_CONFIG');
  for (const name of ['start', 'run', 'status']) {
    if (typeof muse[name] !== 'function') deny('INVALID_TRIGGER_CONFIG');
  }
  if (store === null || typeof store !== 'object') deny('INVALID_TRIGGER_CONFIG');
  for (const name of ['threads', 'appendTurn']) {
    if (typeof store[name] !== 'function') deny('INVALID_TRIGGER_CONFIG');
  }
  if (!scopeOK(scope) || typeof clock !== 'function') deny('INVALID_TRIGGER_CONFIG');

  const byId = new Map();
  for (const trigger of triggers) {
    if (!record(trigger) || !label(trigger.id) || !TRIGGER_KINDS.includes(trigger.kind)) deny('INVALID_TRIGGER_CONFIG');
    if (byId.has(trigger.id)) deny('DUPLICATE_TRIGGER');
    byId.set(trigger.id, trigger);
  }

  const mandates = new Map();
  const buckets = new Map();
  const eventCounts = new Map();
  const fired = [];

  function now() {
    const t = clock();
    if (!integer(t, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_TRIGGER_CLOCK');
    return t;
  }

  function record_(entry) {
    fired.push(Object.freeze(entry));
    if (fired.length > MAX_FIRED) fired.shift();
    return entry;
  }

  // The reviewed permission for a write trigger. Operator-only: this is a
  // module call, and nothing a plan produces can reach it.
  function registerMandate(input) {
    if (!exact(input, ['triggerId', 'id', 'grantedBy', 'grantedAt', 'expiresAt'])) deny('INVALID_MANDATE');
    if (!label(input.triggerId) || !label(input.id) || !label(input.grantedBy)) deny('INVALID_MANDATE');
    if (!integer(input.grantedAt, 0, Number.MAX_SAFE_INTEGER) || !integer(input.expiresAt, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_MANDATE');
    if (input.expiresAt <= input.grantedAt) deny('INVALID_MANDATE');
    const trigger = byId.get(input.triggerId);
    if (!trigger) deny('INVALID_MANDATE');
    if (trigger.mode !== 'write') deny('MANDATE_NOT_APPLICABLE');
    const mandate = Object.freeze({
      triggerId: input.triggerId,
      id: input.id,
      grantedBy: input.grantedBy,
      grantedAt: input.grantedAt,
      expiresAt: input.expiresAt
    });
    mandates.set(input.triggerId, mandate);
    return mandate;
  }

  function revokeMandate(triggerId) {
    if (!label(triggerId)) deny('INVALID_MANDATE');
    return mandates.delete(triggerId);
  }

  function mandateList() {
    return Object.freeze([...mandates.values()].map(m => Object.freeze({ ...m })));
  }

  // The gate. A read trigger always passes. A write trigger passes only with a
  // mandate that is valid at this instant.
  function permit(trigger, at) {
    if (trigger.mode !== 'write') return { ok: true, mandateId: null };
    const mandate = mandates.get(trigger.id);
    if (!mandate) return { ok: false, reason: 'MANDATE_REQUIRED' };
    if (at < mandate.grantedAt) return { ok: false, reason: 'MANDATE_NOT_YET_VALID' };
    if (at >= mandate.expiresAt) return { ok: false, reason: 'MANDATE_EXPIRED' };
    return { ok: true, mandateId: mandate.id };
  }

  function staleTargets(trigger, at) {
    const cutoff = at - trigger.ageMs;
    const prefix = trigger.id + '-';
    return store.threads(scope)
      .filter(thread => trigger.statuses.includes(thread.status) && thread.updatedAt <= cutoff && !thread.threadId.startsWith(prefix))
      .slice(0, MAX_PER_FIRE);
  }

  // Open one thread and run it. The trigger is recorded in the thread's own
  // hash chain, so the engagement is evidence, not just a log line.
  async function engage(trigger, target, at, mandateId) {
    const existing = await muse.status(scope, target.threadId);
    if (existing && existing.thread.status !== 'open') {
      return record_({ triggerId: trigger.id, kind: trigger.kind, at, threadId: target.threadId, status: 'skipped', reason: 'ALREADY_ENGAGED' });
    }
    await muse.start(scope, { threadId: target.threadId, title: target.title, objective: target.objective });
    store.appendTurn(scope, target.threadId, {
      role: 'system',
      kind: 'notice',
      body: { reason: 'TRIGGER_ENGAGED', triggerId: trigger.id, triggerKind: trigger.kind, mode: trigger.mode, mandateId }
    });
    const result = await muse.run(scope, target.threadId);
    return record_({
      triggerId: trigger.id,
      kind: trigger.kind,
      at,
      threadId: target.threadId,
      status: 'engaged',
      outcome: result?.status ?? 'unknown',
      code: result?.code ?? null
    });
  }

  async function attempt(trigger, target, at) {
    const gate = permit(trigger, at);
    if (!gate.ok) {
      return record_({ triggerId: trigger.id, kind: trigger.kind, at, threadId: target.threadId, status: 'skipped', reason: gate.reason });
    }
    try {
      return await engage(trigger, target, at, gate.mandateId);
    } catch (e) {
      return record_({ triggerId: trigger.id, kind: trigger.kind, at, threadId: target.threadId, status: 'skipped', reason: String(e?.message ?? 'ENGAGEMENT_FAILED') });
    }
  }

  // Which triggers are due at this instant. An event trigger is never due on
  // its own; it fires when the host emits its event.
  function due(at = now()) {
    const out = [];
    for (const trigger of byId.values()) {
      if (trigger.kind === 'schedule') {
        const bucket = Math.floor(at / trigger.everyMs);
        const last = buckets.get(trigger.id);
        if (last === undefined || bucket > last) out.push(Object.freeze({ trigger, kind: 'schedule', bucket }));
      } else if (trigger.kind === 'stale') {
        const targets = staleTargets(trigger, at);
        if (targets.length > 0) out.push(Object.freeze({ trigger, kind: 'stale', targets }));
      }
    }
    return Object.freeze(out);
  }

  // Fire everything that is due. A schedule trigger consumes its bucket even
  // when it is skipped for a reason other than a missing mandate, so a
  // blocked trigger does not spin; a missing mandate leaves the bucket
  // unconsumed so the trigger can fire as soon as one is registered.
  async function fire(at = now()) {
    const out = [];
    for (const entry of due(at)) {
      const trigger = entry.trigger;
      if (trigger.kind === 'schedule') {
        const target = {
          threadId: clipId(`${trigger.id}-${entry.bucket}`),
          title: trigger.title,
          objective: trigger.objective
        };
        const result = await attempt(trigger, target, at);
        if (result.status === 'engaged' || (result.reason && !result.reason.startsWith('MANDATE_'))) buckets.set(trigger.id, entry.bucket);
        out.push(result);
        continue;
      }
      if (trigger.kind === 'stale') {
        for (const stale of entry.targets) {
          out.push(await attempt(trigger, {
            threadId: clipId(`${trigger.id}-${stale.threadId}`),
            title: trigger.title,
            objective: `${trigger.objective} (thread ${stale.threadId})`
          }, at));
        }
      }
    }
    return Object.freeze(out);
  }

  // An event from the host re-engages the triggers that declared it. The
  // sequence counts the events each trigger has seen, so an event no trigger
  // declared does not consume a number.
  async function emit(event) {
    if (!label(event)) deny('INVALID_TRIGGER_EVENT');
    const out = [];
    for (const trigger of byId.values()) {
      if (trigger.kind !== 'event' || trigger.event !== event) continue;
      const seq = (eventCounts.get(trigger.id) ?? 0) + 1;
      eventCounts.set(trigger.id, seq);
      const target = {
        threadId: clipId(`${trigger.id}-${event}-${seq}`),
        title: trigger.title,
        objective: `${trigger.objective} (event ${event})`
      };
      out.push(await attempt(trigger, target, now()));
    }
    return Object.freeze(out);
  }

  return Object.freeze({
    triggers: () => Object.freeze([...byId.values()]),
    due,
    fire,
    emit,
    registerMandate,
    revokeMandate,
    mandates: mandateList,
    fired: (limit = 64) => Object.freeze(fired.slice(-Math.min(Math.max(limit, 1), MAX_FIRED)))
  });
}
