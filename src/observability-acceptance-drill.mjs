// The observability drill.
//
// P6 says a failure at three in the morning is a page and not a silence:
// logs, metrics and traces on the paths that matter, with alerts that fire
// on the real failure. The proof it names is a drill that breaks the model
// provider and the database in turn and shows the alert that fired and the
// trace that named the cause.
//
// This drill breaks three things for real and watches each one become a
// page:
//
//   * **the model provider** — the real hosted provider adapter is pointed
//     at an endpoint whose transport fails, so the call fails with the
//     provider's own named refusal (`HOSTED_PROVIDER_CONNECTION_ERROR`).
//     The real inference gateway records the failed call, the real
//     telemetry measures the objective at zero, the real observability store
//     raises a critical service-level alert, and the page that follows
//     names the cause and carries the trace id.
//   * **the database, tampered with** — the durable record the platform
//     keeps is written with a forged row, so the chain no longer recomputes.
//     The telemetry measures the objective at zero, the alert fires, and
//     the page names the sequence number where the chain broke.
//   * **the database, gone** — the store that carries the lease is removed
//     from the disk. Nothing measures now, nothing raises a service-level
//     alert, and the objective has gone quiet. The watch treats a
//     configured subsystem that stopped reporting as a fault, so the quiet
//     becomes a page with the reason the telemetry gave.
//
// Every page is delivered through the real channel transport, against a
// stubbed network so the drill is offline, and every page body is read back
// to confirm it names the objective, the cause and the trace.
//
// What this does not close: this drill runs on one machine against stores
// it created itself. The hosted PostgreSQL is not broken here — that is the
// host-database partition drill's job and it is named as a boundary. The page
// goes to a stubbed webhook, not to a pager service, and the escalation
// surface that carries it is a local file, not the hosted queue. There is no
// OpenTelemetry exporter and no trace propagation between processes: the
// trace is a durable local record of the spans of one failure. And a watch
// that pages a fault once is not a watch that recovers: nothing here closes
// the incident, because closing it is a decision a human makes.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openInferenceGateway } from './inference-gateway.mjs';
import { openAuditChain } from './audit-chain.mjs';
import { openHostedLease } from './hosted-lease.mjs';
import { openObservability } from './observability.mjs';
import { measureSystem } from './system-telemetry.mjs';
import { openFailureTrace } from './failure-trace.mjs';
import { createFailureWatch } from './failure-watch.mjs';
import { createHostedProviderAdapter, createHostedProviderScreener } from './hosted-provider.mjs';
import { createChannelTransport, createChannelScreener } from './channel-delivery.mjs';
import { openEscalationPage } from './failure-watch-escalation.mjs';

export const OBSERVABILITY_DRILL_SCHEMA = 'eternyx-observability-drill-v1';

const deny = code => { throw Error(code); };
const sha256 = value => createHash('sha256').update(value).digest('hex');

const SCOPE = Object.freeze({ actor: 'local-operator', tenant: 'local' });

// A clock that moves forward on its own.
//
// Every store in the drill is written by a process that has no business
// waiting for real time to pass, and a clock that jumps would make a
// measurement look stale for reasons that have nothing to do with the
// failure.
function makeClock() {
  let tick = 1700000000000;
  return () => {
    tick += 1000;
    return tick;
  };
}

// The page.
//
// It is not a webhook call. The page is raised on the real escalation
// surface, which owns the queue, the dedupe, the attempt budget, the chain
// and the screening of the evidence, and the real channel transport carries
// the body the surface built. What the operator reads at three in the
// morning names the objective, the cause, the subsystem and the trace, and
// it carries no value of any kind: no payload, no credential, no sample of
// the data that failed.

// The store the audit chain keeps its entries in, opened directly so a row
// can be forged into it. The append-only triggers refuse an update and a
// delete, and an insert of a row that was never signed is exactly the
// attack the chain exists to catch.
function forgeAuditRow(path, { actor, tenant, at }) {
  const db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  try {
    const head = db.prepare('SELECT head_hash FROM audit_meta WHERE id=1').get().head_hash;
    const payload = JSON.stringify({ event: 'forged', note: 'this row was never signed' });
    db.prepare('INSERT INTO audit_entries(seq,at,actor,tenant,mission_id,event,payload,payload_hash,prev_hash,entry_hash,signature) VALUES(?,?,?,?,NULL,?,?,?,?,?,?)')
      .run(3, at, actor, tenant, 'forged', payload, sha256('something else'), head, sha256('forged entry'), '00'.repeat(32));
  } finally {
    db.close();
  }
}

// The drill.
//
// The page is delivered through the real channel transport. The network is
// stubbed so the drill is offline, and the stub can be replaced so a test
// can prove that a page which cannot be delivered fails the drill instead
// of quietly passing.
export async function runObservabilityDrill({ fetcher = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-observability-drill-'));
  const clock = makeClock();
  const key = randomBytes(48);
  const gatewayPath = join(dir, 'gateway.sqlite');
  const auditPath = join(dir, 'audit.sqlite');
  const leasePath = join(dir, 'lease.sqlite');
  const observabilityPath = join(dir, 'observability.sqlite');
  const tracePath = join(dir, 'traces.sqlite');

  const env = {
    ETERNYX_INFERENCE_GATEWAY_PATH: gatewayPath,
    ETERNYX_AUDIT_CHAIN_PATH: auditPath,
    ETERNYX_HOSTED_LEASE_PATH: leasePath,
    ETERNYX_OBSERVABILITY_PATH: observabilityPath
  };

  const sent = [];
  const channel = createChannelTransport({
    enabled: true,
    endpoint: 'https://alerts.example.test/hook',
    allowedHosts: ['alerts.example.test'],
    screener: createChannelScreener(),
    name: 'drill-page',
    fetcher: fetcher ?? (async (url, init) => {
      sent.push({ url, body: init.body });
      return new Response('ok', { status: 200 });
    })
  });

  const observability = openObservability(observabilityPath, { mode: 'offline-rehearsal', scope: SCOPE, clock });
  const traces = openFailureTrace(tracePath, { mode: 'offline-rehearsal', scope: SCOPE, clock });
  // The page goes through the escalation surface. The transport behind it
  // reaches a stubbed webhook, so the surface is opened as an external
  // candidate — the surface refuses to open a local rehearsal with a
  // transport that reaches another network, and it refuses to open an
  // external candidate without one.
  const escalation = openEscalationPage({
    path: join(dir, 'escalation.sqlite'),
    mode: 'external-candidate',
    scope: SCOPE,
    transport: channel,
    maxAttempts: 3,
    backoffMs: 0,
    clock
  });
  const watch = createFailureWatch({
    observability,
    traces,
    clock,
    page: escalation.route.page
  });

  try {
    // ------------------------------------------------------------------
    // The stores, healthy.
    // ------------------------------------------------------------------
    const lease = openHostedLease(leasePath, { mode: 'local-rehearsal', clock });
    lease.close();

    const audit = openAuditChain(auditPath, { key, clock });
    audit.append(SCOPE, 'mission.started', { missionId: 'mission-drill' });
    audit.append(SCOPE, 'mission.finished', { missionId: 'mission-drill' });
    audit.close();

    const gateway = openInferenceGateway(gatewayPath, { mode: 'offline-review', scope: SCOPE, clock });

    // The alert list is empty while the system is well. A watch that pages
    // all the time is a watch nobody reads, so the silence before the
    // failure is part of the proof.
    const healthy = measureSystem({ env, scope: SCOPE, key, clock });
    const healthySweep = await watch.sweep(healthy.measurements);

    // ------------------------------------------------------------------
    // The model provider breaks.
    // ------------------------------------------------------------------
    const provider = createHostedProviderAdapter({
      enabled: true,
      baseUrl: 'https://provider.example.test/openai',
      allowedHosts: ['provider.example.test'],
      screener: createHostedProviderScreener(),
      timeoutMs: 1000,
      fetcher: async () => { throw Error('the socket closed before the request was sent'); }
    });

    gateway.registerTransport({
      id: 'remote-broken',
      provider: 'hosted-candidate',
      model: 'drill-model',
      digest: sha256('remote-broken'),
      locality: 'remote',
      costMicroUsd: 0,
      adapter: {
        complete: async () => {
          const turn = await provider.generate({ system: 'drill', objective: 'exercise the model path' });
          return { text: turn.text, usage: turn.usage };
        }
      }
    });
    gateway.route('chat', 'remote-broken');

    let providerCause = null;
    try {
      await gateway.complete({
        purpose: 'chat',
        sensitivity: 'public',
        payload: { objective: 'exercise the model path' },
        maxTokens: 64,
        callCostMicroUsd: 0
      });
    } catch (error) {
      providerCause = error instanceof Error ? error.message : 'UNKNOWN';
    }

    const providerStatus = provider.status();
    const failedCalls = gateway.calls(50).filter(call => call.state === 'failed');
    const gatewayEvents = gateway.events(200);
    const failedEvents = gatewayEvents.filter(event => event.event === 'failed');

    const afterProvider = measureSystem({ env, scope: SCOPE, key, clock });
    const providerMeasurement = afterProvider.measurements.find(measurement => measurement.sloId === 'inference.availability');
    const providerSweep = await watch.sweep(afterProvider.measurements, {
      causes: {
        'inference.availability': {
          code: providerCause ?? 'PROVIDER_FAILURE_UNNAMED',
          subsystem: 'hosted-provider',
          detail: 'the provider refused the call'
        }
      }
    });

    // ------------------------------------------------------------------
    // The database breaks: the durable record is tampered with, and the
    // store that carries the lease is gone.
    // ------------------------------------------------------------------
    forgeAuditRow(auditPath, { actor: SCOPE.actor, tenant: SCOPE.tenant, at: clock() });
    const tamperedAudit = openAuditChain(auditPath, { key, clock });
    const chainVerification = tamperedAudit.verify();
    tamperedAudit.close();

    rmSync(leasePath, { force: true });

    const afterDatabase = measureSystem({ env, scope: SCOPE, key, clock });
    const auditMeasurement = afterDatabase.measurements.find(measurement => measurement.sloId === 'audit.integrity');
    const leaseMeasurement = afterDatabase.measurements.find(measurement => measurement.sloId === 'lease.exclusivity');
    const databaseSweep = await watch.sweep(afterDatabase.measurements, {
      causes: {
        'audit.integrity': {
          code: 'AUDIT_CHAIN_BROKEN',
          subsystem: 'audit-chain',
          detail: 'the chain broke at entry ' + String(chainVerification.brokenAt) + ' (' + chainVerification.reason + ')'
        },
        // The model provider is still broken, and the cause is still the
        // provider's own refusal. A fault that is still the same fault is
        // not paged twice.
        'inference.availability': {
          code: 'HOSTED_PROVIDER_CONNECTION_ERROR',
          subsystem: 'hosted-provider',
          detail: 'the provider refused the call'
        }
      }
    });

    gateway.close();

    // ------------------------------------------------------------------
    // What the operator would see.
    // ------------------------------------------------------------------
    const pages = [...providerSweep.pages, ...databaseSweep.pages];
    const pageBodies = sent.map(entry => JSON.parse(entry.body));
    const pageFor = sloId => pageBodies.find(body => body.evidence.some(item => item.content?.objective === sloId)) ?? null;
    const traceFor = traceId => traces.trace(traceId);

    const providerPage = pages.find(page => page.sloId === 'inference.availability') ?? null;
    const auditPage = pages.find(page => page.sloId === 'audit.integrity') ?? null;
    const silencePage = pages.find(page => page.sloId === 'lease.exclusivity') ?? null;
    const providerTrace = providerPage ? traceFor(providerPage.traceId) : null;
    const auditTrace = auditPage ? traceFor(auditPage.traceId) : null;
    const silenceTrace = silencePage ? traceFor(silencePage.traceId) : null;

    const providerBody = pageFor('inference.availability');
    const auditBody = pageFor('audit.integrity');
    const silenceBody = pageFor('lease.exclusivity');

    const controls = {
      // The system was quiet while it was well.
      alertListWasSilentWhileHealthy: healthySweep.alerts.length === 0 && healthySweep.pages.length === 0,
      // The provider really failed, and the failure was named.
      providerFailureWasNamed: providerCause === 'HOSTED_PROVIDER_CONNECTION_ERROR' && providerStatus.lastError === 'HOSTED_PROVIDER_CONNECTION_ERROR',
      gatewayRecordedTheFailedCall: failedCalls.length === 1 && failedCalls[0].reason === 'HOSTED_PROVIDER_CONNECTION_ERROR',
      gatewayLogCarriesTheFailure: failedEvents.length === 1 && failedEvents[0].detail?.reason === 'HOSTED_PROVIDER_CONNECTION_ERROR',
      // The metric really moved, and the alert really fired.
      providerObjectiveMeasuredAsFailure: providerMeasurement?.state === 'measured' && providerMeasurement.value === 0,
      providerAlertFired: providerSweep.alerts.some(alert => alert.sloId === 'inference.availability' && alert.severity === 'critical' && alert.reason === 'OBJECTIVE_BREACHED'),
      providerTraceNamesTheCause: providerTrace?.rootCause?.code === 'HOSTED_PROVIDER_CONNECTION_ERROR',
      providerPageWasDelivered: providerPage?.delivered === true && providerPage.channelStatus === 200,
      providerPageNamesTheCauseAndTheTrace: typeof providerBody?.evidence?.[0]?.content?.cause === 'string' && providerBody.evidence[0].content.cause === 'HOSTED_PROVIDER_CONNECTION_ERROR' && providerBody.evidence[0].content.traceId === providerPage.traceId,
      // The database was tampered with, and the chain says where it broke.
      databaseBreakWasDetected: chainVerification.valid === false && chainVerification.reason === 'PAYLOAD_HASH_MISMATCH',
      databaseObjectiveMeasuredAsFailure: auditMeasurement?.state === 'measured' && auditMeasurement.value === 0,
      databaseAlertFired: databaseSweep.alerts.some(alert => alert.sloId === 'audit.integrity' && alert.severity === 'critical' && alert.reason === 'OBJECTIVE_BREACHED'),
      databaseTraceNamesTheCause: auditTrace?.rootCause?.code === 'AUDIT_CHAIN_BROKEN',
      databasePageWasDelivered: auditPage?.delivered === true && auditPage.channelStatus === 200,
      databasePageNamesTheCauseAndTheTrace: auditBody?.evidence?.[0]?.content?.cause === 'AUDIT_CHAIN_BROKEN' && auditBody.evidence[0].content.traceId === auditPage.traceId,
      // The store that vanished became silence, and the silence became a page.
      vanishedStoreWentSilent: leaseMeasurement?.state === 'unmeasured' && leaseMeasurement.reason === 'the configured store is not present on disk',
      silenceRaisedNoServiceLevelAlert: databaseSweep.alerts.every(alert => alert.sloId !== 'lease.exclusivity'),
      silenceStillPaged: silencePage?.delivered === true && silencePage.cause === 'SUBSYSTEM_SILENT',
      silenceTraceNamesTheCause: silenceTrace?.rootCause?.code === 'SUBSYSTEM_SILENT',
      silencePageNamesTheReason: silenceBody?.evidence?.[0]?.content?.cause === 'SUBSYSTEM_SILENT' && silenceBody.evidence[0].content.detail === 'the configured store is not present on disk',
      // The watch did not page the objectives that were merely idle.
      watchDidNotPageNoise: healthySweep.pages.length === 0 && databaseSweep.pages.every(page => page.sloId !== 'lease.exclusivity' || page.cause === 'SUBSYSTEM_SILENT'),
      // The same fault is not paged twice.
      repeatFaultWasSuppressed: databaseSweep.suppressed.some(entry => entry.sloId === 'inference.availability' && entry.cause === 'HOSTED_PROVIDER_CONNECTION_ERROR'),
      // The records are intact.
      traceChainVerifies: traces.verify().valid,
      incidentChainVerifies: observability.verify().valid,
      incidentsWereDeclared: observability.incidents().length === 3,
      // The pages were raised on the escalation surface, not assembled by
      // the drill: three escalations, one per fault, each delivered, each
      // carrying screened evidence, and the chain recomputes.
      pagesWereRaisedThroughTheEscalationSurface: escalation.surface.list().length === 3 && escalation.surface.list().every(record => record.state === 'delivered'),
      escalationChainVerifies: escalation.surface.verify().valid,
      escalationEvidenceWasScreened: pageBodies.every(body => body.evidence.every(item => item.status === 'admitted' && typeof item.content?.objective === 'string')),
      escalationSurfaceOwnsTheRoute: escalation.surface.evidence().channelContacted === true
    };

    const passed = Object.values(controls).every(value => value === true);

    return {
      schema: OBSERVABILITY_DRILL_SCHEMA,
      status: passed ? 'passed' : 'failed',
      controls,
      evidence: {
        healthy: {
          alerts: healthySweep.alerts,
          pages: healthySweep.pages,
          measured: healthy.measurements.map(measurement => ({ sloId: measurement.sloId, state: measurement.state, value: measurement.value ?? null, reason: measurement.reason ?? null }))
        },
        modelProvider: {
          cause: providerCause,
          providerStatus: { lastError: providerStatus.lastError, lastHttpStatus: providerStatus.lastHttpStatus, calls: providerStatus.calls },
          failedCall: failedCalls[0] ?? null,
          gatewayLog: failedEvents.map(event => ({ seq: event.seq, kind: event.kind, event: event.event, reason: event.detail?.reason ?? null })),
          measurement: { sloId: 'inference.availability', state: providerMeasurement?.state ?? null, value: providerMeasurement?.value ?? null },
          alerts: providerSweep.alerts,
          pages: providerSweep.pages,
          trace: providerTrace === null ? null : { traceId: providerTrace.traceId, rootCause: providerTrace.rootCause, spans: providerTrace.spans.map(span => ({ name: span.name, subsystem: span.subsystem, status: span.status, errorCode: span.errorCode })) }
        },
        database: {
          chainVerification,
          measurement: { sloId: 'audit.integrity', state: auditMeasurement?.state ?? null, value: auditMeasurement?.value ?? null },
          silentMeasurement: { sloId: 'lease.exclusivity', state: leaseMeasurement?.state ?? null, reason: leaseMeasurement?.reason ?? null },
          alerts: databaseSweep.alerts,
          pages: databaseSweep.pages,
          suppressed: databaseSweep.suppressed,
          trace: auditTrace === null ? null : { traceId: auditTrace.traceId, rootCause: auditTrace.rootCause, spans: auditTrace.spans.map(span => ({ name: span.name, subsystem: span.subsystem, status: span.status, errorCode: span.errorCode })) },
          silenceTrace: silenceTrace === null ? null : { traceId: silenceTrace.traceId, rootCause: silenceTrace.rootCause, spans: silenceTrace.spans.map(span => ({ name: span.name, subsystem: span.subsystem, status: span.status, errorCode: span.errorCode })) }
        },
        pages: {
          delivered: channel.status(),
          bodies: pageBodies.map(body => ({
            reason: body.reason,
            severity: body.severity,
            subject: body.subject,
            evidence: body.evidence
          }))
        },
        escalation: {
          chain: escalation.surface.verify(),
          surface: escalation.surface.evidence(),
          escalations: escalation.surface.list().map(record => ({ id: record.id, reason: record.reason, severity: record.severity, subject: record.subject, state: record.state, occurrences: record.occurrences, attempts: record.attempts, route: record.route }))
        },
        records: {
          traces: traces.verify(),
          incidents: observability.incidents().map(incident => ({ id: incident.id, title: incident.title, severity: incident.severity, sloId: incident.slo_id, state: incident.state })),
          incidentChain: observability.verify()
        }
      },
      whatThisDoesNotClose:
        'What this does not close: this drill runs on one machine against stores it created itself, so it breaks ' +
        'the rehearsal plane\'s databases and not the hosted PostgreSQL — that is the host-database partition ' +
        'drill\'s job and it stays a named boundary. The page is delivered to a stubbed webhook and not to a pager ' +
        'service, and the escalation surface that carries it is a local file rather than the hosted queue. The page ' +
        'body is raised on the escalation surface, so it carries the surface\'s own screening verdict on every piece ' +
        'of evidence and the surface\'s own chain, but a page the surface accepted is still not proof that a human ' +
        'read it. There is no OpenTelemetry exporter and no trace propagation between processes: the trace is a ' +
        'durable local record of the spans of one failure. The logs that are read are the gateway\'s own append-only ' +
        'event log and the observability incident chain, not a central log aggregator. And nothing here closes an ' +
        'incident, because closing one is a decision a human makes.'
    };
  } finally {
    try { observability.close(); } catch { /* already closed */ }
    try { traces.close(); } catch { /* already closed */ }
    try { escalation.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
}
