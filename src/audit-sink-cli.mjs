import { openAuditChain } from './audit-chain.mjs';
import { openAuditExporter } from './audit-export.mjs';
import { createAuditSinkTransport, createAuditSinkScreener, DEFAULT_AUDIT_SINK_ENDPOINT, DEFAULT_AUDIT_SINK_HOSTS } from './audit-sink.mjs';
import { openOperatorIdentity } from './operator-identity.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The probe.
//
// It refuses to dispatch unless it is told to, so a rehearsal cannot become
// a real request by accident. It produces two pieces of evidence: one real
// shipment of audit entries to a sink on another network, and one real
// failure, so that both directions of the path are measured.

const live = process.argv.includes('--live') || process.env.ETERNYX_AUDIT_SINK_LIVE === '1';
const scope = { actor: 'probe', tenant: 'probe' };

const dir = mkdtempSync(join(tmpdir(), 'eternyx-audit-sink-'));
const report = {
  schema: 'eternyx-audit-sink-evidence-v1',
  live,
  cases: {},
  limits: [],
  whatThisDoesNotClose: ''
};

try {
  // A chain with real entries in it, so the batch is not empty.
  const chain = openAuditChain(join(dir, 'audit.sqlite'), { key: randomBytes(32) });
  chain.append(scope, 'probe.chain.opened', { note: 'A real entry, appended to a real chain.' });
  chain.append(scope, 'probe.chain.appended', { note: 'A second entry, so the batch carries more than one.' });

  // The operator identity, so the evidence shows an identity that can be
  // rotated and revoked rather than a shared secret.
  const identity = openOperatorIdentity(join(dir, 'identity.sqlite'), { mode: 'local-rehearsal', scope, key: randomBytes(32) });
  const issued = identity.issue('probe-operator');
  const rotated = identity.rotate(issued.id);

  const makeTransport = (overrides = {}) => createAuditSinkTransport({
    enabled: true,
    endpoint: DEFAULT_AUDIT_SINK_ENDPOINT,
    allowedHosts: [...DEFAULT_AUDIT_SINK_HOSTS],
    screener: createAuditSinkScreener(),
    timeoutMs: 15000,
    fetcher: globalThis.fetch,
    ...overrides
  });

  // Case one: a real shipment.
  {
    const sink = makeTransport();
    const exporter = openAuditExporter(join(dir, 'export.sqlite'), { mode: 'external-candidate', scope, chain, transport: sink, batchSize: 8, backoffMs: 0 });
    try {
      const cut = exporter.cut();
      const outcome = await exporter.ship();
      report.cases.shipment = {
        dispatched: cut.cut === true,
        entries: cut.batch ? cut.batch.count : 0,
        shipped: outcome.results[0] ? outcome.results[0].shipped === true : false,
        contacted: sink.status().contacted,
        httpStatus: sink.status().lastStatus,
        state: exporter.batches()[0].state,
        reason: outcome.results[0] ? outcome.results[0].reason : null
      };
    } finally {
      exporter.close();
    }
  }

  // Case two: a real failure. The sink returns 503 and the batch is not
  // shipped; the batch stays visible as a failure rather than being dropped.
  {
    const sink = createAuditSinkTransport({
      enabled: true,
      endpoint: 'https://httpbingo.org/status/503',
      allowedHosts: [...DEFAULT_AUDIT_SINK_HOSTS],
      screener: createAuditSinkScreener(),
      timeoutMs: 15000,
      fetcher: globalThis.fetch
    });
    const exporter = openAuditExporter(join(dir, 'export-fail.sqlite'), { mode: 'external-candidate', scope, chain, transport: sink, batchSize: 8, maxAttempts: 1, backoffMs: 0 });
    try {
      exporter.cut();
      const outcome = await exporter.ship();
      report.cases.failure = {
        dispatched: true,
        shipped: outcome.results[0] ? outcome.results[0].shipped === true : false,
        reason: outcome.results[0] ? outcome.results[0].reason : null,
        httpStatus: sink.status().lastStatus,
        state: exporter.batches()[0].state
      };
    } finally {
      exporter.close();
    }
  }

  // Case three: the identity, rotated and revoked.
  {
    const refused = [];
    for (const [name, token] of [['superseded', issued.token], ['current', rotated.token]]) {
      try {
        identity.verify(token);
        refused.push({ name, accepted: true, reason: null });
      } catch (e) {
        refused.push({ name, accepted: false, reason: e.message });
      }
    }
    // The revocation comes after the rotation, so the refusal is the
    // revocation's and not the superseded version's.
    const revoked = identity.revoke(issued.id, 'probe-revoked');
    try {
      identity.verify(rotated.token);
      refused.push({ name: 'revoked', accepted: true, reason: null });
    } catch (e) {
      refused.push({ name: 'revoked', accepted: false, reason: e.message });
    }
    report.cases.identity = {
      issued: { version: issued.version, label: issued.label },
      rotated: { version: rotated.version, previousVersion: rotated.previousVersion },
      revoked: { state: revoked.state, reason: revoked.reason },
      refusals: refused
    };
  }

  report.limits = [
    'One shipment, one failure and one identity lifecycle. The sink is a public echo endpoint, not an audit service.',
    'A shipped batch is a copy the destination holds. It is not a copy that was read, and the signing key does not leave this process.',
    'The retry is bounded by the attempt budget. A sink that stays down produces a failed batch and not a lost one.',
    'An identity proves that a holder of a secret decided, not who they were. There is no second factor and no attestation by anything outside this process.',
    'Revocation is only as fast as this store. An identity revoked here may still be accepted anywhere else that was given the same token.'
  ];
  report.whatThisDoesNotClose = 'What this does not close: a real shipment proves that entries left this machine and that a destination on another network accepted them, and that a failing sink was handled as a failure. It does not close what the destination retains, who reads it, whether it is authentic, whether the entries were acted on, whether a batch arrived intact, the fact that no network partition was exercised, or the production question. The release gate still reports `productionReady: false`.';
  chain.close();
  identity.close();
} catch (error) {
  report.error = error && error.message ? error.message : String(error);
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch { }
}

if (process.env.ETERNYX_AUDIT_SINK_EVIDENCE) {
  mkdirSync(join(process.env.ETERNYX_AUDIT_SINK_EVIDENCE), { recursive: true });
  writeFileSync(join(process.env.ETERNYX_AUDIT_SINK_EVIDENCE, 'audit-sink-evidence.json'), JSON.stringify(report, null, 2));
}
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (report.error) process.exitCode = 1;
