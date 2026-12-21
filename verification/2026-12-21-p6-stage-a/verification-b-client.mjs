#!/usr/bin/env node
// Verification B — client half.
//
// Runs the real channel transport against the local recorder. Each case gets
// its own transport instance, so each case is measured on its own and no
// state leaks between them.

import { createHash } from 'node:crypto';
import { createChannelTransport, createChannelScreener, deriveDeliveryKey, CHANNEL_DELIVERY_SCHEMA } from '../../src/channel-delivery.mjs';

const base = process.argv[2];
if (!base) {
  process.stdout.write(JSON.stringify({error: 'NO_ENDPOINT'}) + '\n');
  process.exit(1);
}

const out = {
  schema: 'eternyx-p6-stage-a-verification-b-client-v1',
  checks: {},
  observations: {cases: {}},
  modesUsed: ['ok (200)', 'error (500)', 'slow (timeout)']
};

const screener = createChannelScreener();

function escalation(id) {
  return {
    id,
    reason: 'stage-a-verification',
    severity: 'critical',
    subject: 'Stage A rehearsal escalation ' + id,
    route: 'stage-a-recorder',
    createdAt: '2026-12-21T00:00:00.000Z'
  };
}

function transportFor(path, options = {}) {
  return createChannelTransport({
    enabled: true,
    endpoint: base + path,
    allowedHosts: ['127.0.0.1'],
    timeoutMs: 5000,
    screener,
    name: 'stage-a-' + path.replace(/\W+/g, '-'),
    ...options
  });
}

const sha256 = text => createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------ 200 delivery
{
  const transport = transportFor('/recorder/ok');
  const body = {raisedAt: '2026-12-21T00:00:00.000Z', evidence: [{kind: 'stage-a', detail: 'verification'}]};
  const result = await transport.deliver({escalation: escalation('esc-stage-a-ok'), body});
  const status = transport.status();
  out.observations.cases.ok = {result, status};
  out.checks.okDelivered = result.ok === true && result.status === 200 && result.contacted === true;
  out.observations.cases.ok.expectedKey = null;
  out.observations.cases.ok.schema = CHANNEL_DELIVERY_SCHEMA;
}

// ------------------------------------------------------------ 500 delivery
{
  const transport = transportFor('/recorder/error');
  const body = {raisedAt: '2026-12-21T00:00:00.000Z', evidence: [{kind: 'stage-a', detail: 'verification'}]};
  const result = await transport.deliver({escalation: escalation('esc-stage-a-error'), body});
  const status = transport.status();
  out.observations.cases.error = {result, status};
  out.checks.error500Handled = result.ok === false && result.status === 500 && result.reason === 'CHANNEL_HTTP_500';
  out.checks.error500AttemptedOnce = status.attempts === 1 && status.failed === 1;
}

// -------------------------------------------------------------- timeout
{
  const transport = transportFor('/recorder/slow');
  const body = {raisedAt: '2026-12-21T00:00:00.000Z', evidence: [{kind: 'stage-a', detail: 'verification'}]};
  const result = await transport.deliver({escalation: escalation('esc-stage-a-timeout'), body});
  const status = transport.status();
  out.observations.cases.timeout = {result, status};
  out.checks.timeoutHandled = result.ok === false && result.reason === 'CHANNEL_TIMEOUT';
  out.checks.timeoutUncertain = result.uncertain === true;
  out.checks.timeoutAttemptedOnce = status.attempts === 1;
}

// --------------------------------------------- retry and idempotency shape
// Two deliveries of the same escalation and body must carry the same key, and
// two different bodies must not.
{
  const transport = transportFor('/recorder/ok');
  const body = {raisedAt: '2026-12-21T00:00:00.000Z', evidence: [{kind: 'stage-a', detail: 'verification'}]};
  await transport.deliver({escalation: escalation('esc-stage-a-key'), body});
  await transport.deliver({escalation: escalation('esc-stage-a-key'), body});
  const status = transport.status();
  out.observations.cases.idempotency = {status};
  out.checks.noAutomaticRetry = status.attempts === 2 && status.contacted === 2;
}

// The key the recorder actually saw is checked in the parent, against the
// bytes the recorder actually received. Here the derivation is confirmed to
// be a pure function of the escalation id and the body hash.
{
  const bodyHash = sha256('rendered-body-placeholder');
  const key = deriveDeliveryKey({escalationId: 'esc-stage-a-ok', bodyHash});
  out.observations.cases.keyDerivation = {
    keyLength: key.length,
    deterministic: key === deriveDeliveryKey({escalationId: 'esc-stage-a-ok', bodyHash}),
    differsByEscalation: key !== deriveDeliveryKey({escalationId: 'esc-stage-a-other', bodyHash}),
    differsByBody: key !== deriveDeliveryKey({escalationId: 'esc-stage-a-ok', bodyHash: sha256('other')})
  };
  out.checks.keyIsDerived = out.observations.cases.keyDerivation.deterministic
    && out.observations.cases.keyDerivation.differsByEscalation
    && out.observations.cases.keyDerivation.differsByBody;
}

process.stdout.write(JSON.stringify(out) + '\n');
