import { createHash } from 'node:crypto';
import { createContextScreener, createGuardedContext } from './guarded-context.mjs';

// The real external channel.
//
// Everything else in this repository that reaches outward stops at the edge
// of the machine. The escalation surface has a queue, a retry budget, a
// backoff and an expiry, but the transport behind it writes into a local
// outbox and reports `contacted: false`, because it contacted nobody. That
// is the honest arrangement and it is also the reason the delivery,
// retry and expiry paths were never measured against anything real.
//
// This module is the transport that actually sends.
//
// The rules are the same ones the hosted provider path obeys, because the
// reasons are the same ones:
//
//   * the host is allow-listed by the operator and there is no any-host mode;
//   * the scheme is https and redirects are not followed;
//   * the outbound body is screened by the guard, and a withheld record is
//     never sent;
//   * the delivery key is derived, never supplied, so a retry cannot become a
//     second message;
//   * a deadline is real: an expired delivery is not sent and says so;
//   * the result says what happened, including the status code the channel
//     returned, and it never claims a contact that did not happen.
//
// What this does not close: a delivered message is a message a channel
// accepted, not a message a human read, and not a message that was acted on.
// The channel is not this repository, so what it retains, who it forwards to
// and whether it delivers at all are outside every boundary here. The retry
// is bounded and the expiry is real, but a bounded retry against a channel
// that is down produces an undeliverable escalation and not a page.
export const CHANNEL_DELIVERY_SCHEMA = 'eternyx-channel-delivery-v1';

export const DEFAULT_CHANNEL_ENDPOINT = 'https://httpbingo.org/post';
export const DEFAULT_CHANNEL_HOSTS = Object.freeze(['httpbingo.org']);

const MAX_RESPONSE_BYTES = 262144;
const deny = code => { throw new Error(code); };
const hostLabel = value => typeof value === 'string' && /^[a-z0-9.-]{1,253}$/.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function parseEndpoint(raw, allowedHosts) {
  if (typeof raw !== 'string' || raw.length > 512) deny('INVALID_CHANNEL_ENDPOINT');
  if (raw.includes('..')) deny('INVALID_CHANNEL_ENDPOINT');
  let url;
  try {
    url = new URL(raw);
  } catch {
    deny('INVALID_CHANNEL_ENDPOINT');
  }
  if (url.protocol !== 'https:') deny('CHANNEL_REQUIRES_HTTPS');
  if (url.username || url.password) deny('INVALID_CHANNEL_ENDPOINT');
  if (url.hash) deny('INVALID_CHANNEL_ENDPOINT');
  if (!hostLabel(url.hostname)) deny('INVALID_CHANNEL_ENDPOINT');
  if (!allowedHosts.includes(url.hostname)) deny('CHANNEL_HOST_NOT_ALLOWED');
  return url;
}

// The delivery key.
//
// It is derived from the escalation and the body, so the same delivery
// retried carries the same key and a delivery that was never made cannot be
// confused with one that was.
export function deriveDeliveryKey({ escalationId, bodyHash }) {
  return createHash('sha256').update(JSON.stringify({ escalationId, bodyHash })).digest('hex');
}

export function createChannelTransport({
  enabled = false,
  endpoint = DEFAULT_CHANNEL_ENDPOINT,
  allowedHosts = DEFAULT_CHANNEL_HOSTS,
  apiKey = null,
  timeoutMs = 10000,
  clock = Date.now,
  fetcher = globalThis.fetch,
  screener = null,
  expiresAt = null,
  name = 'https-webhook'
} = {}) {
  if (enabled !== true) deny('CHANNEL_TRANSPORT_DISABLED');
  if (!Array.isArray(allowedHosts) || allowedHosts.length < 1 || allowedHosts.length > 8 || !allowedHosts.every(hostLabel)) deny('INVALID_CHANNEL_ALLOWED_HOSTS');
  const url = parseEndpoint(endpoint, allowedHosts);
  if (apiKey !== null && (typeof apiKey !== 'string' || apiKey.length < 8 || apiKey.length > 4096)) deny('INVALID_CHANNEL_API_KEY');
  if (!integer(timeoutMs, 500, 120000)) deny('INVALID_CHANNEL_TIMEOUT');
  if (typeof clock !== 'function') deny('INVALID_CHANNEL_CLOCK');
  if (typeof fetcher !== 'function') deny('INVALID_CHANNEL_FETCHER');
  if (expiresAt !== null && !integer(expiresAt, 0, Number.MAX_SAFE_INTEGER)) deny('INVALID_CHANNEL_EXPIRY');
  if (!screener || typeof screener.screen !== 'function') deny('CHANNEL_SCREENER_REQUIRED');
  if (typeof name !== 'string' || name.length < 1 || name.length > 64) deny('INVALID_CHANNEL_NAME');

  const state = { attempts: 0, contacted: 0, delivered: 0, failed: 0, expired: 0, withheld: 0, lastStatus: null, lastReason: null };

  // The body that goes out.
  //
  // It is the escalation's own body, with the evidence already screened by
  // the surface, and it is screened once more here because this is the last
  // place it can be stopped.
  function renderBody({ escalation, body }) {
    return JSON.stringify({
      schema: CHANNEL_DELIVERY_SCHEMA,
      escalationId: escalation.id,
      reason: escalation.reason,
      severity: escalation.severity,
      subject: escalation.subject,
      route: escalation.route,
      raisedAt: body.raisedAt ?? escalation.createdAt,
      evidence: body.evidence ?? []
    });
  }

  async function deliver({ escalation, body }) {
    state.attempts++;
    const at = clock();
    // The deadline is real. An expired delivery is not sent, and it says
    // that it was not sent rather than reporting a failure that implies a
    // contact.
    if (expiresAt !== null && at > expiresAt) {
      state.expired++;
      state.lastReason = 'CHANNEL_DELIVERY_EXPIRED';
      return { ok: false, at, contacted: false, reason: 'CHANNEL_DELIVERY_EXPIRED' };
    }

    const rendered = renderBody({ escalation, body });
    const screened = screener.screen({ source: 'channel-outbound', id: 'escalation-body', content: rendered });
    if (!screened.shown) {
      state.withheld++;
      state.lastReason = 'CHANNEL_CONTENT_WITHHELD';
      return { ok: false, at, contacted: false, reason: 'CHANNEL_CONTENT_WITHHELD' };
    }

    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': deriveDeliveryKey({ escalationId: escalation.id, bodyHash: createHash('sha256').update(rendered).digest('hex') }) };
    if (apiKey !== null) headers.Authorization = 'Bearer ' + apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetcher(url.toString(), { method: 'POST', headers, body: screened.text, redirect: 'error', signal: controller.signal });
    } catch (error) {
      state.failed++;
      state.lastReason = error && error.name === 'AbortError' ? 'CHANNEL_TIMEOUT' : 'CHANNEL_CONNECTION_ERROR';
      // The request may or may not have reached the channel. The delivery is
      // not resolved, and it is not reported as resolved.
      return { ok: false, at: clock(), contacted: true, reason: state.lastReason, uncertain: true };
    } finally {
      clearTimeout(timer);
    }

    state.contacted++;
    state.lastStatus = response.status;
    if (response.ok) {
      state.delivered++;
      state.lastReason = null;
      return { ok: true, at: clock(), contacted: true, status: response.status };
    }
    state.failed++;
    state.lastReason = 'CHANNEL_HTTP_' + response.status;
    return { ok: false, at: clock(), contacted: true, status: response.status, reason: state.lastReason };
  }

  function status() {
    return {
      schema: CHANNEL_DELIVERY_SCHEMA,
      name,
      endpoint: url.origin + url.pathname,
      attempts: state.attempts,
      contacted: state.contacted,
      delivered: state.delivered,
      failed: state.failed,
      expired: state.expired,
      withheld: state.withheld,
      lastStatus: state.lastStatus,
      lastReason: state.lastReason,
      expiresAt
    };
  }

  return Object.freeze({
    name,
    // This transport reaches another network. The surface checks this before
    // it opens, so the mode cannot be a lie about the locality.
    external: true,
    // The channel is contacted only when a delivery actually goes out, so
    // the surface's evidence follows the attempts and not a declaration.
    get contacted() { return state.contacted > 0; },
    deliver,
    status
  });
}

export function createChannelScreener() {
  return createContextScreener(createGuardedContext());
}
