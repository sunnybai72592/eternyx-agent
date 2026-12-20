import { createContextScreener, createGuardedContext } from './guarded-context.mjs';

// The hosted provider.
//
// Until now the only inference in this repository ran on IPv4 loopback
// against a local Ollama server. That is a real model call, but it is not a
// hosted path: nothing in it proves that a request can leave the machine, be
// answered by a provider on another network, and come back as a failure the
// operator can see.
//
// This module is that path. It speaks the OpenAI chat-completions wire shape
// to an explicitly named provider over HTTPS, and it is deliberately narrow:
//
//   1. The provider host is allow-listed by the operator. There is no
//      "any host" mode and no host discovered from the request. A transport
//      that can be pointed anywhere by its input is a transport that can be
//      pointed at a loopback service, a metadata service or an internal
//      address by whoever can influence the input.
//
//   2. Content is screened before it is sent. The record that would go to
//      the provider is inspected by the same guard the rest of the system
//      uses, and a withheld record is never dispatched. A hosted provider is
//      outside the trust root, so nothing reaches it uninspected.
//
//   3. The failures are real failures. A provider error keeps its status
//      code, a truncated or malformed answer is refused rather than repaired,
//      and an answer that does not match the request is not sent on to a
//      caller as if it did.
//
// What this does not close: reaching a provider is not the same as trusting
// it. The provider still sees whatever passed the screen, still retains
// whatever it retains, and this client cannot attest any of that. The
// evidence this module produces proves that one request was sent, one
// answer came back, and one failure was handled. It does not prove the
// provider's retention policy, its terms, its data handling or its uptime.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'hosted-provider.transport',
  kind: 'transport',
  screening: 'transport-policy',
  delegates: null,
  note: 'The hosted adapter carries no content of its own; it applies the transport policy.'
});

export const HOSTED_PROVIDER_SCHEMA = 'eternyx-hosted-provider-v1';

export const DEFAULT_HOSTED_BASE_URL = 'https://text.pollinations.ai/openai';
export const DEFAULT_HOSTED_MODEL = 'openai-fast';
export const DEFAULT_HOSTED_HOSTS = Object.freeze(['text.pollinations.ai']);

const MAX_RESPONSE_BYTES = 1048576;
const MAX_ERROR_DETAIL_CHARS = 240;
const deny = code => { throw new Error(code); };
const label = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value);
// A model id is a name inside a JSON body, never a path and never a URL, so
// a publisher segment ("openai/gpt-6-luna") is part of the name. The
// characters allowed are still only those a name is made of.
const modelLabel = value => typeof value === 'string' && /^[A-Za-z0-9._:\/-]{1,64}$/.test(value);
const hostLabel = value => typeof value === 'string' && /^[a-z0-9.-]{1,253}$/.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

// A base URL is only a base URL if it is one. No credentials, no fragment,
// no path traversal, no relative form.
function parseBaseUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || raw.length > 512) deny('INVALID_HOSTED_BASE_URL');
  // The URL parser normalises a path away, so a traversal segment has to be
  // refused in the raw text or it is invisible by the time it is parsed.
  if (raw.includes('..')) deny('INVALID_HOSTED_BASE_URL');
  let url;
  try {
    url = new URL(raw);
  } catch {
    deny('INVALID_HOSTED_BASE_URL');
  }
  if (url.protocol !== 'https:') deny('HOSTED_TRANSPORT_REQUIRES_HTTPS');
  if (url.username || url.password) deny('INVALID_HOSTED_BASE_URL');
  if (url.hash) deny('INVALID_HOSTED_BASE_URL');
  if (url.pathname.includes('..')) deny('INVALID_HOSTED_BASE_URL');
  if (!hostLabel(url.hostname)) deny('INVALID_HOSTED_BASE_URL');
  if (!allowedHosts.includes(url.hostname)) deny('HOSTED_PROVIDER_HOST_NOT_ALLOWED');
  return url;
}

// Cache evidence. A provider may answer a repeated request from a shared
// cache. That answer is a real answer, but it is not a *fresh* hosted
// generation, and a record that cannot tell the difference would let a
// week-old reply be reported as a model call that just happened.
//
// The evidence is read from the response headers only. The body is not
// trusted to describe where the answer came from.
export function readCacheEvidence(headers) {
  const get = name => {
    try {
      const value = headers?.get?.(name);
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    } catch {
      return null;
    }
  };
  const xCache = get('x-cache');
  const cfStatus = get('cf-cache-status');
  const age = get('age');
  const cacheDate = get('x-cache-date');
  let hit = false;
  let source = null;
  if (xCache) {
    const tokens = xCache.split(/[\s,]+/).map(token => token.toUpperCase());
    if (tokens.includes('HIT')) {
      hit = true;
      source = `x-cache:${xCache}`;
    }
  }
  if (!hit && cfStatus) {
    const value = cfStatus.toUpperCase();
    if (value === 'HIT' || value === 'STALE') {
      hit = true;
      source = `cf-cache-status:${cfStatus}`;
    }
  }
  if (!hit && age !== null && Number.isFinite(Number(age)) && Number(age) > 0) {
    hit = true;
    source = `age:${age}`;
  }
  return { hit, source, cacheDate };
}

// A provider error message is useful evidence, but it is also content the
// provider chose. It is kept short, stripped of control characters, and
// never used as anything but a label.
export function sanitiseErrorDetail(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > MAX_ERROR_DETAIL_CHARS ? cleaned.slice(0, MAX_ERROR_DETAIL_CHARS) : cleaned;
}

export function createHostedProviderAdapter({
  enabled = false,
  baseUrl = DEFAULT_HOSTED_BASE_URL,
  model = DEFAULT_HOSTED_MODEL,
  allowedHosts = DEFAULT_HOSTED_HOSTS,
  apiKey = null,
  timeoutMs = 60000,
  maxTokens = 1024,
  fetcher = globalThis.fetch,
  screener = null,
  provider = 'hosted-candidate',
  requireFresh = true,
  nonce = false
} = {}) {
  if (enabled !== true) deny('HOSTED_PROVIDER_DISABLED');
  if (!Array.isArray(allowedHosts) || allowedHosts.length < 1 || allowedHosts.length > 8 ||
      !allowedHosts.every(hostLabel)) deny('INVALID_HOSTED_ALLOWED_HOSTS');
  const url = parseBaseUrl(baseUrl, allowedHosts);
  if (!modelLabel(model)) deny('INVALID_HOSTED_MODEL');
  if (apiKey !== null && (typeof apiKey !== 'string' || apiKey.length < 8 || apiKey.length > 4096)) deny('INVALID_HOSTED_API_KEY');
  if (!integer(timeoutMs, 1000, 120000)) deny('INVALID_HOSTED_TIMEOUT');
  if (!integer(maxTokens, 1, 4096)) deny('INVALID_HOSTED_MAX_TOKENS');
  if (typeof fetcher !== 'function') deny('INVALID_HOSTED_FETCHER');
  if (!provider || !label(provider)) deny('INVALID_HOSTED_PROVIDER');
  if (requireFresh !== true && requireFresh !== false) deny('INVALID_HOSTED_REQUIRE_FRESH');
  if (nonce !== true && nonce !== false) deny('INVALID_HOSTED_NONCE');
  // A hosted provider is outside the trust root. Nothing is dispatched
  // without a screen, and a screen that is not a screen is not a screen.
  if (!screener || typeof screener.screen !== 'function') deny('HOSTED_PROVIDER_SCREENER_REQUIRED');

  const calls = { total: 0, failed: 0, bytesSent: 0, bytesReceived: 0, withheld: 0, cached: 0 };
  let lastHttpStatus = null;
  let lastError = null;
  let lastErrorDetail = null;
  let lastModel = null;
  let lastCache = { hit: false, source: null, cacheDate: null };

  function buildUserContent({ objective, context, conversation, projectContext, researchContext }) {
    if (researchContext !== undefined) return JSON.stringify({ query: objective, evidence: JSON.parse(researchContext) });
    if (projectContext !== undefined) return JSON.stringify({ objective, selectedSource: JSON.parse(projectContext) });
    if (conversation !== undefined) return JSON.stringify({ message: objective, previousConversation: JSON.parse(conversation) });
    if (context === undefined) return objective;
    return JSON.stringify({ objective, selectedMemory: JSON.parse(context) });
  }

  async function readProviderErrorDetail(response) {
    try {
      const text = await response.text();
      calls.bytesReceived += Buffer.byteLength(text, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return null;
      const parsed = JSON.parse(text);
      const candidate = parsed?.error?.message ?? parsed?.error ?? parsed?.message;
      return sanitiseErrorDetail(typeof candidate === 'string' ? candidate : null);
    } catch {
      return null;
    }
  }

  async function generate({ system, objective, context, conversation, projectContext, researchContext }) {
    if (typeof system !== 'string' || system.length > 10000 || typeof objective !== 'string' || objective.length > 2000) deny('INVALID_MODEL_REQUEST');
    if (context !== undefined && (typeof context !== 'string' || Buffer.byteLength(context, 'utf8') > 4096)) deny('INVALID_MODEL_REQUEST');
    if (conversation !== undefined && (context !== undefined || typeof conversation !== 'string' || Buffer.byteLength(conversation, 'utf8') > 4096)) deny('INVALID_MODEL_REQUEST');
    if (projectContext !== undefined && (context !== undefined || conversation !== undefined || typeof projectContext !== 'string' || Buffer.byteLength(projectContext, 'utf8') > 4096)) deny('INVALID_MODEL_REQUEST');
    if (researchContext !== undefined && (context !== undefined || conversation !== undefined || projectContext !== undefined || typeof researchContext !== 'string' || Buffer.byteLength(researchContext, 'utf8') > 4096)) deny('INVALID_MODEL_REQUEST');

    let userContent;
    try {
      userContent = buildUserContent({ objective, context, conversation, projectContext, researchContext });
    } catch {
      deny('INVALID_MODEL_REQUEST');
    }

    // A shared cache answers repeated requests. The provider's own
    // documentation says a request may be answered from a cache and that a
    // changed request is what avoids it, so when the caller asks for a fresh
    // generation the request carries a marker that makes it unique. The
    // marker is added before the screen, so what is sent is what was
    // screened.
    let nonceId = null;
    if (nonce) {
      nonceId = globalThis.crypto?.randomUUID
        ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
        : String(Date.now()) + Math.random().toString(16).slice(2, 10);
      userContent = `${userContent}\n\nRequest id: ${nonceId}. Do not repeat this id in the answer.`;
    }

    // The screen is the last gate before the request leaves the machine. A
    // withheld record is not sent, and the reason is counted, not logged
    // with the content.
    const screened = screener.screen({ source: 'hosted-outbound', id: 'user-message', content: userContent });
    if (!screened.shown) {
      calls.withheld++;
      lastError = 'HOSTED_CONTENT_WITHHELD';
      deny('HOSTED_CONTENT_WITHHELD');
    }

    const body = JSON.stringify({
      model,
      stream: false,
      max_tokens: maxTokens,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: screened.text }
      ]
    });
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey !== null) headers.Authorization = 'Bearer ' + apiKey;

    calls.total++;
    lastError = null;
    lastErrorDetail = null;
    lastCache = { hit: false, source: null, cacheDate: null };
    calls.bytesSent += Buffer.byteLength(body, 'utf8');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetcher(url.toString(), {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: controller.signal
      });
    } catch (error) {
      calls.failed++;
      lastError = error && error.name === 'AbortError' ? 'HOSTED_PROVIDER_TIMEOUT' : 'HOSTED_PROVIDER_CONNECTION_ERROR';
      deny(lastError);
    } finally {
      clearTimeout(timer);
    }

    lastHttpStatus = response.status;
    lastCache = readCacheEvidence(response.headers);
    if (!response.ok) {
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_HTTP_ERROR';
      // The provider's own words about why it refused are kept as a short,
      // sanitised label. They are evidence for the operator; they are never
      // treated as content and never echoed beyond the character budget.
      lastErrorDetail = await readProviderErrorDetail(response);
      deny('HOSTED_PROVIDER_HTTP_ERROR');
    }

    const contentType = response.headers?.get?.('content-type') || '';
    if (!contentType.includes('json')) {
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_INVALID_RESPONSE';
      deny('HOSTED_PROVIDER_INVALID_RESPONSE');
    }

    let raw;
    try {
      const text = await response.text();
      calls.bytesReceived += Buffer.byteLength(text, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) deny('HOSTED_PROVIDER_RESPONSE_TOO_LARGE');
      raw = JSON.parse(text);
    } catch (error) {
      calls.failed++;
      lastError = error && error.message === 'HOSTED_PROVIDER_RESPONSE_TOO_LARGE'
        ? 'HOSTED_PROVIDER_RESPONSE_TOO_LARGE'
        : 'HOSTED_PROVIDER_INVALID_RESPONSE';
      deny(lastError);
    }

    const choice = raw?.choices?.[0];
    const content = choice?.message?.content;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.choices) || raw.choices.length !== 1 ||
        !choice || choice.index !== 0 || choice.message?.role !== 'assistant' ||
        typeof content !== 'string' || content.trim().length === 0) {
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_INVALID_RESPONSE';
      deny('HOSTED_PROVIDER_INVALID_RESPONSE');
    }
    if (choice.finish_reason === 'length') {
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_TRUNCATED';
      deny('HOSTED_PROVIDER_TRUNCATED');
    }
    if (choice.message.refusal) {
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_REFUSED';
      deny('HOSTED_PROVIDER_REFUSED');
    }

    // A cached answer is a real answer, but it is not a fresh generation.
    // Reporting it as one would be a claim the evidence does not support,
    // so it is refused here rather than left for the caller to guess.
    if (requireFresh && lastCache.hit) {
      calls.cached++;
      calls.failed++;
      lastError = 'HOSTED_PROVIDER_CACHED_RESPONSE';
      deny('HOSTED_PROVIDER_CACHED_RESPONSE');
    }

    lastModel = typeof raw.model === 'string' ? raw.model : null;
    lastError = null;
    lastErrorDetail = null;
    return content;
  }

  function status() {
    return {
      schema: HOSTED_PROVIDER_SCHEMA,
      locality: 'remote',
      provider,
      model,
      endpoint: url.origin + url.pathname,
      calls: calls.total,
      failed: calls.failed,
      withheld: calls.withheld,
      cached: calls.cached,
      bytesSent: calls.bytesSent,
      bytesReceived: calls.bytesReceived,
      lastHttpStatus,
      lastError,
      lastErrorDetail,
      lastModel,
      lastCache: { ...lastCache },
      requireFresh,
      nonceApplied: nonce === true,
      screeningApplied: true
    };
  }

  return Object.freeze({
    locality: 'remote',
    provider,
    model,
    generate,
    status
  });
}

// A screen for a hosted provider. The caller may pass one in; this is the
// default and it is the same guard the rest of the system uses.
export function createHostedProviderScreener() {
  return createContextScreener(createGuardedContext());
}
