// The provider-neutral HTTP adapter.
//
// Milestone 7 plugs a model provider into the gateway seam. The seam is
// provider-neutral on purpose: this module knows how to make an HTTP request,
// how to read a streamed response, how to meter it and how to hand the text
// back — but it does not know any provider. The operator supplies the
// endpoint, the credential and the two pure functions that make it their
// provider's shape:
//
//   buildRequest(request) -> { body, headers }   how this provider wants the
//                                                   planner request encoded
//   parsePlan(text) -> plan                       how this provider's streamed
//                                                   text becomes a plan
//
// Three rules keep this from becoming a hardcoded integration:
//
//   * The endpoint is operator-supplied and must be `https:` — a plaintext
//     endpoint is refused unless it is a loopback address, which is the
//     rehearsal case. No provider name, URL or path is baked in here.
//   * The credential is held by the operator, is sent only to that endpoint,
//     and never appears in an error, in a plan, in a thread or in a receipt.
//   * Everything the provider sends is untrusted data. The text is passed to
//     the operator's parser and the result is re-validated by the gateway
//     against the closed plan schema, so a provider cannot smuggle a step
//     kind, a tool or an input past validation.
//
// The adapter meters what it read: every chunk is counted against the
// gateway's byte budget and every decoded delta is streamed to the gateway's
// listener, so a run can show progress and can be stopped before an unbounded
// response is read.

const deny = code => { throw Error(code); };
const record = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.getPrototypeOf({});
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
export const MAX_ADAPTER_BYTES = 4194304;
export const MAX_ADAPTER_TIMEOUT_MS = 120000;

function isLoopback(hostname) {
  return LOOPBACK.has(hostname.replace(/^\[|\]$/g, ''));
}

// A provider answer that is not text is not usable, and an error message must
// not carry the credential or the provider's body back into the thread.
function safeText(value) {
  return typeof value === 'string' ? value : '';
}

export function createHttpGatewayAdapter({
  endpoint,
  credential,
  credentialHeader = 'authorization',
  credentialScheme = 'Bearer ',
  headers = {},
  method = 'POST',
  buildRequest,
  parsePlan,
  fetchImpl,
  timeoutMs = 30000,
  maxBytes = MAX_ADAPTER_BYTES,
  allowLoopback = true
} = {}) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) deny('INVALID_GATEWAY_ADAPTER');
  let url;
  try { url = new URL(endpoint); } catch { deny('INVALID_GATEWAY_ADAPTER'); }
  if (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && isLoopback(url.hostname))) {
    deny('GATEWAY_ENDPOINT_DENIED');
  }
  if (typeof credential !== 'string' && typeof credential !== 'function') deny('INVALID_GATEWAY_ADAPTER');
  if (typeof credential === 'string' && (credential.length === 0 || credential.length > 4096)) deny('INVALID_GATEWAY_ADAPTER');
  if (typeof credentialHeader !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(credentialHeader)) deny('INVALID_GATEWAY_ADAPTER');
  if (typeof credentialScheme !== 'string' || credentialScheme.length > 32) deny('INVALID_GATEWAY_ADAPTER');
  if (!record(headers)) deny('INVALID_GATEWAY_ADAPTER');
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(key) || typeof value !== 'string' || value.length > 4096) deny('INVALID_GATEWAY_ADAPTER');
  }
  if (method !== 'POST') deny('INVALID_GATEWAY_ADAPTER');
  if (typeof buildRequest !== 'function' || typeof parsePlan !== 'function') deny('INVALID_GATEWAY_ADAPTER');
  if (typeof fetchImpl !== 'function') deny('INVALID_GATEWAY_ADAPTER');
  if (!integer(timeoutMs, 100, MAX_ADAPTER_TIMEOUT_MS)) deny('INVALID_GATEWAY_ADAPTER');
  if (!integer(maxBytes, 1024, MAX_ADAPTER_BYTES)) deny('INVALID_GATEWAY_ADAPTER');

  const urlText = url.toString();

  async function propose(request, meter) {
    const built = buildRequest(request);
    if (!record(built) || !Object.hasOwn(built, 'body')) deny('INVALID_GATEWAY_REQUEST');
    const body = typeof built.body === 'string' ? built.body : JSON.stringify(built.body);
    if (Buffer.byteLength(body, 'utf8') > maxBytes) deny('GATEWAY_REQUEST_TOO_LARGE');

    const requestHeaders = { ...headers };
    if (record(built.headers)) {
      for (const [key, value] of Object.entries(built.headers)) {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(key) || typeof value !== 'string' || value.length > 4096) deny('INVALID_GATEWAY_REQUEST');
        requestHeaders[key] = value;
      }
    }
    // The credential is resolved at call time, so an operator can hold it in a
    // keyring or an environment read and never hand a copy to this module.
    const secret = typeof credential === 'function' ? credential() : credential;
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > 4096) deny('GATEWAY_CREDENTIAL_UNAVAILABLE');
    requestHeaders[credentialHeader] = credentialScheme + secret;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(urlText, {
        method,
        headers: requestHeaders,
        body,
        signal: controller.signal
      });
    } catch {
      deny('GATEWAY_PROVIDER_UNREACHABLE');
    } finally {
      clearTimeout(timer);
    }

    if (!response || typeof response !== 'object') deny('GATEWAY_PROVIDER_UNREACHABLE');
    const status = Number(response.status);
    if (!Number.isSafeInteger(status) || status < 200 || status > 299) deny('GATEWAY_PROVIDER_ERROR');

    let text = '';
    let read = 0;
    const body_ = response.body;
    if (body_ && typeof body_.getReader === 'function') {
      const reader = body_.getReader();
      const decoder = new TextDecoder('utf-8');
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const bytes = chunk.value;
          if (!(bytes instanceof Uint8Array)) deny('GATEWAY_PROVIDER_STREAM_INVALID');
          read += bytes.byteLength;
          if (read > maxBytes) {
            try { await reader.cancel(); } catch { /* the stream is being dropped anyway */ }
            deny('GATEWAY_RESPONSE_TOO_LARGE');
          }
          if (meter && typeof meter.report === 'function') meter.report(bytes.byteLength);
          const delta = decoder.decode(bytes, { stream: true });
          if (delta.length > 0) {
            text += delta;
            if (meter && typeof meter.stream === 'function') meter.stream(delta);
          }
        }
      } catch (e) {
        const code = String(e?.message ?? '');
        // A budget refusal or a size refusal is the gateway's own verdict and
        // must not be flattened into a generic stream failure.
        if (code === 'GATEWAY_RESPONSE_TOO_LARGE' || code.startsWith('MODEL_GATEWAY_')) throw e;
        deny('GATEWAY_PROVIDER_STREAM_FAILED');
      }
      const tail = decoder.decode();
      if (tail.length > 0) {
        text += tail;
        if (meter && typeof meter.stream === 'function') meter.stream(tail);
      }
    } else if (typeof response.text === 'function') {
      text = safeText(await response.text());
      const size = Buffer.byteLength(text, 'utf8');
      if (size > maxBytes) deny('GATEWAY_RESPONSE_TOO_LARGE');
      if (meter && typeof meter.report === 'function') meter.report(size);
      if (meter && typeof meter.stream === 'function' && text.length > 0) meter.stream(text);
    } else {
      deny('GATEWAY_PROVIDER_STREAM_INVALID');
    }

    if (text.length === 0) deny('GATEWAY_PROVIDER_EMPTY');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) deny('GATEWAY_RESPONSE_TOO_LARGE');

    const plan = parsePlan(text);
    if (!record(plan)) deny('GATEWAY_PLAN_INVALID');
    return plan;
  }

  return Object.freeze({
    name: 'http',
    propose
  });
}
