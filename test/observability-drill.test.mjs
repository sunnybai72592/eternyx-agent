import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runObservabilityDrill } from '../src/observability-acceptance-drill.mjs';

test('the drill breaks the provider and the database and each failure becomes a page', async () => {
  const report = await runObservabilityDrill();

  assert.equal(report.status, 'passed');
  for (const [name, value] of Object.entries(report.controls)) assert.equal(value, true, name);

  // The provider really failed, with the provider's own named refusal.
  assert.equal(report.evidence.modelProvider.cause, 'HOSTED_PROVIDER_CONNECTION_ERROR');
  assert.equal(report.evidence.modelProvider.failedCall.state, 'failed');
  assert.equal(report.evidence.modelProvider.measurement.value, 0);

  // The database really broke, and the chain says where.
  assert.equal(report.evidence.database.chainVerification.valid, false);
  assert.equal(report.evidence.database.chainVerification.reason, 'PAYLOAD_HASH_MISMATCH');
  assert.equal(report.evidence.database.measurement.value, 0);

  // The store that vanished went quiet, and the quiet still paged.
  assert.equal(report.evidence.database.silentMeasurement.state, 'unmeasured');

  // Every page carries the objective, the cause and the trace, and it was
  // screened before it entered the body.
  const bodies = report.evidence.pages.bodies;
  assert.equal(bodies.length, 3);
  for (const body of bodies) {
    assert.ok(body.evidence.length > 0);
    assert.ok(body.evidence[0].content.objective);
    assert.ok(body.evidence[0].content.cause);
    assert.ok(body.evidence[0].content.traceId);
    assert.equal(body.evidence[0].status, 'admitted');
  }
  assert.ok(bodies.some(body => body.evidence[0].content.cause === 'HOSTED_PROVIDER_CONNECTION_ERROR'));
  assert.ok(bodies.some(body => body.evidence[0].content.cause === 'AUDIT_CHAIN_BROKEN'));
  assert.ok(bodies.some(body => body.evidence[0].content.cause === 'SUBSYSTEM_SILENT'));

  // The pages were raised on the escalation surface, not built by the drill.
  assert.equal(report.evidence.escalation.chain.valid, true);
  assert.equal(report.evidence.escalation.escalations.length, 3);
  assert.equal(report.evidence.escalation.escalations.every(record => record.state === 'delivered'), true);
  assert.equal(report.evidence.escalation.surface.channelContacted, true);
  assert.ok(bodies.some(body => body.reason === 'SERVICE_LEVEL_BREACHED'));
  assert.ok(bodies.some(body => body.reason === 'SUBSYSTEM_SILENT'));

  // The trace named the cause.
  assert.equal(report.evidence.modelProvider.trace.rootCause.code, 'HOSTED_PROVIDER_CONNECTION_ERROR');
  assert.equal(report.evidence.database.trace.rootCause.code, 'AUDIT_CHAIN_BROKEN');
  assert.equal(report.evidence.database.silenceTrace.rootCause.code, 'SUBSYSTEM_SILENT');
});

test('the report carries no value from the system it watched', async () => {
  const report = await runObservabilityDrill();
  const text = JSON.stringify(report);

  assert.ok(!text.includes('mission-drill'), 'the report carries the payload that was measured');
  assert.ok(!text.includes('this row was never signed'), 'the report carries the forged row');
  assert.ok(!/Bearer [A-Za-z0-9._-]{8,}/.test(text), 'the report carries an authorization header');
});

test('the report names what it does not close', async () => {
  const report = await runObservabilityDrill();
  assert.match(report.whatThisDoesNotClose, /^What this does not close:/);
  assert.match(report.whatThisDoesNotClose, /hosted PostgreSQL/);
});

test('a page that cannot be delivered fails the drill and is not turned into a skip', async () => {
  const report = await runObservabilityDrill({
    fetcher: async () => { throw Error('the pager service is unreachable'); }
  });

  assert.equal(report.status, 'failed');
  assert.equal(report.controls.providerPageWasDelivered, false);
  assert.equal(report.controls.databasePageWasDelivered, false);
  assert.equal(report.controls.silenceStillPaged, false);
});

test('the command line runs the drill and writes the evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-observability-cli-'));
  const target = join(dir, 'evidence.json');
  try {
    execFileSync(process.execPath, ['src/observability-drill-cli.mjs', '--out', target], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    assert.ok(existsSync(target));
    const report = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(report.status, 'passed');
    assert.equal(report.schema, 'eternyx-observability-drill-v1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
