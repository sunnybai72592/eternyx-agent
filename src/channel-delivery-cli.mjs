import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEscalationSurface } from './escalation-surface.mjs';
import {
  createChannelTransport,
  createChannelScreener,
  DEFAULT_CHANNEL_ENDPOINT,
  DEFAULT_CHANNEL_HOSTS,
  CHANNEL_DELIVERY_SCHEMA
} from './channel-delivery.mjs';

// The channel probe.
//
// It answers three questions with three real requests to a real channel on
// another network:
//
//   1. does a delivery arrive, and does the channel say so;
//   2. does a failing channel get retried, and does the attempt budget end
//      in `undeliverable` rather than in a claim of delivery;
//   3. does an expired delivery get refused without being sent.
//
// Nothing here is simulated. The failing channel is a channel that really
// answers 503, and the expiry is a real deadline that has really passed.
//
// It refuses to dispatch unless it is told to, so a rehearsal cannot become
// a real delivery by accident.
const PROBE_SCHEMA = 'eternyx-channel-probe-v1';

function hosts() {
  const raw = process.env.ETERNYX_CHANNEL_ALLOWED_HOSTS;
  if (!raw) return [...DEFAULT_CHANNEL_HOSTS];
  return raw.split(',').map(value => value.trim()).filter(Boolean);
}

function endpoint() {
  return process.env.ETERNYX_CHANNEL_ENDPOINT || DEFAULT_CHANNEL_ENDPOINT;
}

const live = process.argv.includes('--live') || process.env.ETERNYX_CHANNEL_LIVE === '1';
if (!live) {
  console.error('Refusing to dispatch. A channel probe contacts another network: pass --live (or set ETERNYX_CHANNEL_LIVE=1).');
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), 'eternyx-channel-'));
const scope = { actor: 'probe', tenant: 'probe' };
const evidence = { schema: PROBE_SCHEMA, channelSchema: CHANNEL_DELIVERY_SCHEMA, at: new Date().toISOString(), mode: 'live-channel-probe', cases: {} };

try {
  // 1. A real delivery.
  {
    const transport = createChannelTransport({ enabled: true, endpoint: endpoint(), allowedHosts: hosts(), screener: createChannelScreener(), timeoutMs: 15000 });
    const surface = openEscalationSurface(join(dir, 'send.sqlite'), { mode: 'external-candidate', scope, transport, maxAttempts: 3, backoffMs: 0 });
    try {
      const raised = surface.raise({ mandateId: 'probe-mandate', reason: 'DELIVERY_FAILED', subject: 'Channel probe: one real delivery', evidence: [{ source: 'probe', id: 'note', content: 'A synthetic record with nothing hostile in it.' }] });
      const outcome = await surface.deliver();
      const state = surface.inspect(raised.escalation.id);
      evidence.cases.delivery = {
        dispatched: true,
        delivered: state.state === 'delivered',
        state: state.state,
        attempts: state.attempts,
        contacted: transport.status().contacted > 0,
        httpStatus: transport.status().lastStatus,
        reason: outcome.results[0]?.reason ?? null
      };
    } finally {
      surface.close();
    }
  }

  // 2. A real retry against a channel that really fails.
  {
    const transport = createChannelTransport({ enabled: true, endpoint: process.env.ETERNYX_CHANNEL_FAILING_ENDPOINT || 'https://httpbingo.org/status/503', allowedHosts: hosts(), screener: createChannelScreener(), timeoutMs: 15000 });
    const surface = openEscalationSurface(join(dir, 'retry.sqlite'), { mode: 'external-candidate', scope, transport, maxAttempts: 3, backoffMs: 0 });
    try {
      const raised = surface.raise({ mandateId: 'probe-mandate-retry', reason: 'DELIVERY_FAILED', subject: 'Channel probe: a channel that really fails', evidence: [] });
      const rounds = [];
      for (let round = 0; round < 3; round++) {
        const outcome = await surface.deliver();
        rounds.push({ attempted: outcome.attempted, reason: outcome.results[0]?.reason ?? null });
      }
      const state = surface.inspect(raised.escalation.id);
      evidence.cases.retry = {
        dispatched: true,
        attempts: state.attempts,
        rounds,
        state: state.state,
        delivered: state.state === 'delivered',
        contacted: transport.status().contacted > 0,
        httpStatus: transport.status().lastStatus,
        reason: transport.status().lastReason
      };
    } finally {
      surface.close();
    }
  }

  // 3. A real expiry. The deadline has really passed, so nothing is sent.
  {
    const transport = createChannelTransport({ enabled: true, endpoint: endpoint(), allowedHosts: hosts(), screener: createChannelScreener(), timeoutMs: 15000, expiresAt: Date.now() - 1000 });
    const surface = openEscalationSurface(join(dir, 'expired.sqlite'), { mode: 'external-candidate', scope, transport, maxAttempts: 2, backoffMs: 0 });
    try {
      const raised = surface.raise({ mandateId: 'probe-mandate-expired', reason: 'MANDATE_EXPIRED', subject: 'Channel probe: a delivery past its deadline', evidence: [] });
      let outcome = await surface.deliver();
      // The budget is spent too, so the escalation ends where an escalation
      // ends rather than staying pending for ever.
      while (outcome.results[0]?.reason !== 'ESCALATION_UNDELIVERABLE') outcome = await surface.deliver();
      const state = surface.inspect(raised.escalation.id);
      evidence.cases.expiry = {
        dispatched: false,
        sent: transport.status().contacted > 0,
        reason: outcome.results[0]?.reason ?? null,
        transportReason: transport.status().lastReason,
        state: state.state,
        attempts: state.attempts
      };
    } finally {
      surface.close();
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

evidence.limits = [
  'One delivery, one retry sequence and one expiry. The channel is a public test endpoint, not a paging service.',
  'A delivered message is a message the channel accepted. It is not a message a human read.',
  'The retry is bounded by the attempt budget. A channel that stays down produces an undeliverable escalation and not a page.',
  'The delivery key is derived, so a retry cannot become a second message, but the channel is not obliged to honour it.'
];
evidence.whatThisDoesNotClose = "What this does not close: a real delivery proves that a request left this machine, that a channel on another network accepted it, and that a failing channel and an expired delivery were handled as failures. It does not close what the channel retains, who it forwards to, whether a human was reached, whether the channel honours an idempotency key, the availability of the channel, or the production question. The release gate still reports `productionReady: false`.";

const outIndex = process.argv.indexOf('--out');
if (outIndex > -1 && process.argv[outIndex + 1]) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.argv[outIndex + 1], JSON.stringify(evidence, null, 2) + '\n');
  console.log('Evidence written to ' + process.argv[outIndex + 1]);
}
console.log(JSON.stringify(evidence, null, 2));

const ok = evidence.cases.delivery.delivered && evidence.cases.delivery.contacted &&
  evidence.cases.retry.state === 'undeliverable' && evidence.cases.retry.attempts === 3 &&
  evidence.cases.expiry.sent === false && evidence.cases.expiry.reason === 'CHANNEL_DELIVERY_EXPIRED';
if (!ok) process.exitCode = 1;
