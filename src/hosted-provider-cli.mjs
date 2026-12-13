import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createHostedProviderAdapter,
  createHostedProviderScreener,
  DEFAULT_HOSTED_BASE_URL,
  DEFAULT_HOSTED_MODEL,
  DEFAULT_HOSTED_HOSTS,
  HOSTED_PROVIDER_SCHEMA
} from './hosted-provider.mjs';

// The hosted probe.
//
// This is the only place in the repository that is allowed to send a request
// to a provider on another network. It exists to produce two pieces of
// evidence and no more:
//
//   1. one real call that succeeds, with the provider's own answer;
//   2. one real failure, produced by asking the provider for a model that
//      does not exist, so the failure is the provider's failure and not a
//      simulation of one.
//
// It dispatches only when it is told to. `--live` or ETERNYX_HOSTED_LIVE=1 is
// required, so a probe cannot be triggered by accident and no rehearsal can
// silently become a real request.
//
// The probe prints what happened and writes it as evidence. It never claims
// more than it did: one call, one failure, one screening decision.
const PROBE_SCHEMA = 'eternyx-hosted-provider-probe-v1';

function hosts() {
  const raw = process.env.ETERNYX_HOSTED_ALLOWED_HOSTS;
  if (!raw) return [...DEFAULT_HOSTED_HOSTS];
  return raw.split(',').map(value => value.trim()).filter(Boolean);
}

function number(raw, fallback) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function digest(text) {
  return 'sha256:' + createHash('sha256').update(text).digest('hex');
}

async function timed(fn) {
  const started = Date.now();
  try {
    const value = await fn();
    return { ok: true, elapsedMs: Date.now() - started, value };
  } catch (error) {
    return { ok: false, elapsedMs: Date.now() - started, error: error instanceof Error ? error.message : 'HOSTED_PROVIDER_CONNECTION_ERROR' };
  }
}

const live = process.argv.includes('--live') || process.env.ETERNYX_HOSTED_LIVE === '1';
if (!live) {
  console.error('Refusing to dispatch. A hosted probe reaches another network: pass --live (or set ETERNYX_HOSTED_LIVE=1).');
  process.exit(2);
}

const baseUrl = process.env.ETERNYX_HOSTED_BASE_URL || DEFAULT_HOSTED_BASE_URL;
const model = process.env.ETERNYX_HOSTED_MODEL || DEFAULT_HOSTED_MODEL;
const apiKey = process.env.ETERNYX_HOSTED_API_KEY || null;
const timeoutMs = number(process.env.ETERNYX_HOSTED_TIMEOUT_MS, 60000);
const screener = createHostedProviderScreener();

const adapter = createHostedProviderAdapter({
  enabled: true,
  baseUrl,
  model,
  allowedHosts: hosts(),
  apiKey,
  timeoutMs,
  screener
});

const call = await timed(() => adapter.generate({
  system: 'You are a hosted-path probe. Answer with the requested token only.',
  objective: 'Reply with exactly: HOSTED_OK'
}));

// The real failure: a model identifier the provider does not know. The
// provider decides what that means; this client only records it.
const failureModel = `${model}-no-such-model-probe`;
const failing = createHostedProviderAdapter({
  enabled: true,
  baseUrl,
  model: failureModel,
  allowedHosts: hosts(),
  apiKey,
  timeoutMs,
  screener: createHostedProviderScreener()
});
const failure = await timed(() => failing.generate({
  system: 'You are a hosted-path probe. Answer with the requested token only.',
  objective: 'Reply with exactly: HOSTED_OK'
}));

const answer = call.ok ? String(call.value) : null;
const evidence = {
  schema: PROBE_SCHEMA,
  providerSchema: HOSTED_PROVIDER_SCHEMA,
  at: new Date().toISOString(),
  mode: 'live-hosted-probe',
  endpoint: adapter.status().endpoint,
  requestedModel: model,
  servedModel: adapter.status().lastModel,
  screening: { applied: true, withheld: adapter.status().withheld },
  call: {
    dispatched: true,
    ok: call.ok,
    elapsedMs: call.elapsedMs,
    httpStatus: adapter.status().lastHttpStatus,
    answerDigest: answer === null ? null : digest(answer),
    answerPreview: answer === null ? null : answer.slice(0, 200),
    error: call.ok ? null : call.error
  },
  failure: {
    dispatched: true,
    ok: failure.ok,
    elapsedMs: failure.elapsedMs,
    httpStatus: failing.status().lastHttpStatus,
    error: failure.ok ? null : failure.error,
    reason: failure.ok ? null : "The provider refused an unknown model identifier. The failure is the provider's."
  },
  limits: [
    'One call and one failure. No retry, no fallback, no provider switch.',
    'The client cannot attest what the provider retains, logs or trains on.',
    'Screening proves what left the machine was inspected, not that the provider is trustworthy.',
    'The provider serves an anonymous free tier: identity, quota and terms are not verified by this probe.'
  ],
  whatThisDoesNotClose: "What this does not close: a successful hosted call proves that one request left this machine, one answer came back and one provider failure was handled. It does not close the provider's retention, terms, data handling, availability or quota, it does not close the absence of authentication on the free tier, and it does not close the fact that the request was carried over a network this repository does not control."
};

const outIndex = process.argv.indexOf('--out');
if (outIndex > -1 && process.argv[outIndex + 1]) {
  const target = process.argv[outIndex + 1];
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(evidence, null, 2) + '\n');
  console.log('Evidence written to ' + target);
}
console.log(JSON.stringify(evidence, null, 2));
if (!call.ok || failure.ok) process.exitCode = 1;
