// The failure watch's page route, through the real escalation surface.
//
// The watch decides *what* broke: an objective outside its target, or a
// subsystem that stopped reporting. It knows the cause and the trace id, and
// it knows how to retry, back off and re-arm. What it did not know is what
// the rest of this repository already knew: that a page is not a message, it
// is a durable, hash-chained, human-owned record, and that the words in it
// come from outside the trust root.
//
// So the page route is not a webhook call. It raises an escalation on the
// surface, hands it the failure as screened evidence, and lets the surface
// own the queue, the dedupe, the attempt budget, the chain and the truth
// about whether anybody was contacted.
//
// The rules this route keeps:
//
//   1. A page is raised, not sent. The route returns what the surface
//      decided, and the surface's own attempt budget decides whether a
//      retry happens. A failure to deliver is not a resolution: the
//      escalation stays open and stays visible.
//   2. The evidence is screened by the surface before it enters a body.
//      A record the guard quarantines is withheld entirely, and the page
//      carries the reason and the digest and not the bytes.
//   3. One fault raises one escalation. The surface dedupes on the mandate,
//      the reason and the subject, so a repeated fault is counted on the
//      existing escalation instead of becoming a second page.
//   4. The page never carries a credential, a payload or a sample of the
//      data that failed. It carries the objective, the cause, the
//      subsystem, the trace id and the measured value.
//
// What this does not close: the route raises an escalation, and the transport
// behind the surface is whatever the operator configured. A page that a
// channel accepted is a message a channel accepted — not a message a human
// read, and not a message that was acted on. The surface's own evidence
// carries whether an external channel was really contacted, and this route
// does not override it.
import { openEscalationSurface } from './escalation-surface.mjs';

export const FAILURE_WATCH_ESCALATION_SCHEMA = 'eternyx-failure-watch-escalation-v1';

const deny = code => { throw Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);

// The reason the surface carries for each kind of fault.
//
// These are the same two words the drill and the watch already used, and
// they are reasons the surface knows, so a page is a promise the surface
// keeps rather than a body it cannot classify.
export const FAILURE_WATCH_REASONS = Object.freeze({
  breached: 'SERVICE_LEVEL_BREACHED',
  silent: 'SUBSYSTEM_SILENT'
});

export function failureWatchReason(kind) {
  if (kind !== 'breached' && kind !== 'silent') deny('INVALID_FAULT_KIND');
  return FAILURE_WATCH_REASONS[kind];
}

// The subject the operator reads at three in the morning.
export function failureWatchSubject({ sloId, kind }) {
  if (!label(sloId)) deny('INVALID_FAULT_SUBJECT');
  if (kind !== 'breached' && kind !== 'silent') deny('INVALID_FAULT_KIND');
  return 'Objective ' + sloId + ' ' + kind;
}

// The evidence id.
//
// The guard labels are narrower than the surface's own: a label carries no
// dots. The objective id does, so it is spelled with dashes here, and the
// objective itself is carried in the content where it belongs.
export function failureWatchEvidenceId(sloId) {
  if (!label(sloId)) deny('INVALID_FAULT_SUBJECT');
  const safe = 'objective-' + sloId.replace(/[^A-Za-z0-9_-]/g, '-');
  return safe.length > 64 ? safe.slice(0, 64) : safe;
}

// The evidence the page carries.
//
// It is a plain object because it is machine-built, and it is inspected as
// the exact bytes it serialises to before it enters a body. There is no
// payload and no credential in it: the measured value and the target are
// the only numbers, and the cause detail is the reason the telemetry gave.
export function failureWatchEvidence(request) {
  if (!request || typeof request !== 'object') deny('INVALID_PAGE_REQUEST');
  const cause = request.cause ?? {};
  const measurement = request.measurement ?? {};
  return {
    objective: request.sloId,
    kind: request.kind,
    cause: cause.code ?? null,
    subsystem: cause.subsystem ?? null,
    detail: cause.detail === null || cause.detail === undefined ? null : String(cause.detail).slice(0, 256),
    value: measurement.value ?? null,
    target: measurement.target ?? null,
    traceId: request.traceId ?? null,
    incidentId: request.incident?.id ?? null,
    attempt: request.attempt ?? null
  };
}

// The page route.
//
// It takes a surface that is already open — the surface owns its own
// transport, its own scope and its own operator capability — and it returns
// the shape the watch expects of a page: whether it was delivered, the
// status the channel returned, and why it was not when it was not.
export function createEscalationPage({ surface, mandateId = 'failure-watch' } = {}) {
  if (!surface || typeof surface.raise !== 'function' || typeof surface.deliver !== 'function' || typeof surface.inspect !== 'function') deny('INVALID_ESCALATION_SURFACE');
  if (!label(mandateId)) deny('INVALID_ESCALATION_MANDATE');

  async function page(request) {
    const reason = failureWatchReason(request.kind);
    const subject = failureWatchSubject({ sloId: request.sloId, kind: request.kind });
    const content = failureWatchEvidence(request);
    const raised = surface.raise({
      mandateId,
      reason,
      subject,
      evidence: [{ source: 'failure-watch', id: failureWatchEvidenceId(request.sloId), content }]
    });
    const outcome = await surface.deliver();
    const attempt = outcome.results.find(result => result.id === raised.escalation.id) ?? null;
    const record = surface.inspect(raised.escalation.id);
    const delivery = surface.events(200).find(event => event.escalation_id === raised.escalation.id && (event.kind === 'escalation.delivered' || event.kind === 'escalation.delivery_failed')) ?? null;
    const delivered = record.state === 'delivered';
    return {
      delivered,
      status: delivery?.detail?.status ?? null,
      reason: delivered ? null : (attempt?.reason ?? record.state.toUpperCase()),
      escalationId: raised.escalation.id,
      escalationState: record.state,
      occurrences: record.occurrences,
      bodyHash: record.bodyHash,
      route: record.route,
      evidence: record.body.evidence,
      repeated: raised.raised === false
    };
  }

  return Object.freeze({ page, schema: FAILURE_WATCH_ESCALATION_SCHEMA });
}

// Open a surface and a page route together.
//
// The mode and the transport have to agree: a surface that reaches another
// network cannot be opened as a local rehearsal, and a surface that
// contacts nobody cannot be opened as an external candidate. The surface
// refuses both, and this helper does not weaken it.
export function openEscalationPage({ path, mode = 'local-rehearsal', scope, transport = null, operatorKey = null, identity = null, maxAttempts = 5, backoffMs = 60000, clock = Date.now, mandateId = 'failure-watch' } = {}) {
  const surface = openEscalationSurface(path, { mode, scope, transport, operatorKey, identity, maxAttempts, backoffMs, clock });
  const route = createEscalationPage({ surface, mandateId });
  return Object.freeze({
    schema: FAILURE_WATCH_ESCALATION_SCHEMA,
    surface,
    route,
    close: () => surface.close()
  });
}
