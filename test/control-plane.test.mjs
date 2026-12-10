import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openControlPlane, SUBSYSTEMS, CONTROL_PLANE_SCHEMA, DEFAULT_SCOPE } from '../src/control-plane.mjs';
import { openAuditChain } from '../src/audit-chain.mjs';
import { openCapabilityRegistry } from '../src/capability-registry.mjs';
import { openCostLedger } from '../src/cost-ledger.mjs';
import { openDurableScheduler } from '../src/durable-scheduler.mjs';
import { openHostedLease } from '../src/hosted-lease.mjs';
import { openInferenceGateway } from '../src/inference-gateway.mjs';
import { openObjectiveQueue } from '../src/objective-queue.mjs';
import { openObjectiveRuntime } from '../src/objective-runtime.mjs';
import { openObservability } from '../src/observability.mjs';
import { openPolicyArtifacts } from '../src/policy-artifacts.mjs';
import { openSemanticMemory } from '../src/semantic-memory.mjs';

const KEY = Buffer.from('a'.repeat(64), 'hex');
const SCOPE = { actor: 'local-operator', tenant: 'local' };

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-control-plane-'));
  return {
    dir,
    paths: {
      'ETERNYX_INFERENCE_GATEWAY_PATH': join(dir, 'gateway.sqlite'),
      'ETERNYX_CAPABILITY_REGISTRY_PATH': join(dir, 'capabilities.sqlite'),
      'ETERNYX_POLICY_ARTIFACTS_PATH': join(dir, 'policy.sqlite'),
      'ETERNYX_OBJECTIVE_RUNTIME_PATH': join(dir, 'runtime.sqlite'),
      'ETERNYX_SEMANTIC_MEMORY_PATH': join(dir, 'memory.sqlite'),
      'ETERNYX_HOSTED_LEASE_PATH': join(dir, 'lease.sqlite'),
      'ETERNYX_MISSION_SCHEDULER_PATH': join(dir, 'scheduler.sqlite'),
      'ETERNYX_QUEUE_PATH': join(dir, 'queue.sqlite'),
      'ETERNYX_COST_LEDGER_PATH': join(dir, 'ledger.sqlite'),
      'ETERNYX_AUDIT_CHAIN_PATH': join(dir, 'audit.sqlite'),
      'ETERNYX_OBSERVABILITY_PATH': join(dir, 'observability.sqlite')
    }
  };
}

function seed(paths) {
  const gateway = openInferenceGateway(paths.ETERNYX_INFERENCE_GATEWAY_PATH, { mode: 'offline-review', scope: SCOPE });
  gateway.close();
  const capabilities = openCapabilityRegistry(paths.ETERNYX_CAPABILITY_REGISTRY_PATH, { mode: 'offline-review', scope: SCOPE });
  capabilities.close();
  const policy = openPolicyArtifacts(paths.ETERNYX_POLICY_ARTIFACTS_PATH, { mode: 'offline-review', scope: SCOPE });
  policy.close();
  const runtime = openObjectiveRuntime(paths.ETERNYX_OBJECTIVE_RUNTIME_PATH, { mode: 'offline-review', scope: SCOPE });
  runtime.close();
  const memory = openSemanticMemory(paths.ETERNYX_SEMANTIC_MEMORY_PATH, { mode: 'offline-rehearsal', scope: SCOPE });
  memory.close();
  const lease = openHostedLease(paths.ETERNYX_HOSTED_LEASE_PATH, { mode: 'local-rehearsal' });
  lease.close();
  const scheduler = openDurableScheduler(paths.ETERNYX_MISSION_SCHEDULER_PATH, { mode: 'local-rehearsal' });
  scheduler.close();
  const queue = openObjectiveQueue(paths.ETERNYX_QUEUE_PATH, { mode: 'local-rehearsal' });
  queue.close();
  const ledger = openCostLedger(paths.ETERNYX_COST_LEDGER_PATH);
  ledger.close();
  const audit = openAuditChain(paths.ETERNYX_AUDIT_CHAIN_PATH, { key: KEY });
  audit.append(SCOPE, 'control-plane.probe', { probe: true });
  audit.close();
  const observability = openObservability(paths.ETERNYX_OBSERVABILITY_PATH, { mode: 'offline-rehearsal', scope: SCOPE });
  observability.record('mission.success-rate', 1);
  observability.close();
}

test('one status reports every governed subsystem that keeps durable state', () => {
  const { dir, paths } = workspace();
  try {
    seed(paths);
    const plane = openControlPlane({ env: paths, key: KEY });
    try {
      const status = plane.status();
      assert.equal(status.schema, CONTROL_PLANE_SCHEMA);
      assert.equal(status.state, 'healthy');
      assert.deepEqual(status.findings, []);
      assert.equal(status.totals.subsystems, SUBSYSTEMS.length);
      assert.equal(status.totals.configured, SUBSYSTEMS.length);
      assert.equal(status.totals.present, SUBSYSTEMS.length);
      for (const subsystem of status.subsystems) {
        assert.equal(subsystem.configured, true);
        assert.equal(subsystem.present, true);
        assert.deepEqual(subsystem.findings, []);
      }
      const ids = status.subsystems.map(item => item.id);
      for (const descriptor of SUBSYSTEMS) assert.equal(ids.includes(descriptor.id), true);
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a store that is configured but absent is a finding, not a silent omission', () => {
  const { dir, paths } = workspace();
  try {
    const missing = join(dir, 'never-created.sqlite');
    const env = { ...paths, ETERNYX_QUEUE_PATH: missing };
    const plane = openControlPlane({ env, key: KEY });
    try {
      const status = plane.status();
      assert.equal(status.state, 'degraded');
      const finding = status.findings.find(item => item.subsystem === 'objective-queue');
      assert.ok(finding);
      assert.equal(finding.code, 'CONTROL_PLANE_STORE_MISSING');
      assert.equal(finding.severity, 'error');
      const reported = status.subsystems.find(item => item.id === 'objective-queue');
      assert.equal(reported.configured, true);
      assert.equal(reported.present, false);
      // A status request must never create the store it is reporting about.
      assert.equal(existsSync(missing), false);
      const doctor = plane.doctor();
      assert.equal(doctor.state, 'degraded');
      assert.equal(doctor.findings.length, status.findings.length);
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a subsystem whose chain no longer recomputes degrades the whole system', () => {
  const { dir, paths } = workspace();
  try {
    seed(paths);
    const db = new DatabaseSync(paths.ETERNYX_AUDIT_CHAIN_PATH);
    db.exec('DROP TRIGGER IF EXISTS audit_no_update');
    db.prepare('UPDATE audit_entries SET entry_hash = ? WHERE seq = 1').run('0'.repeat(64));
    db.close();
    const plane = openControlPlane({ env: paths, key: KEY });
    try {
      const status = plane.status();
      assert.equal(status.state, 'degraded');
      const finding = status.findings.find(item => item.subsystem === 'audit-chain');
      assert.ok(finding);
      assert.equal(finding.code, 'CONTROL_PLANE_CHAIN_INVALID');
      const verification = plane.verify();
      assert.equal(verification.valid, false);
      const chain = verification.chains.find(item => item.id === 'audit-chain');
      assert.equal(chain.valid, false);
      assert.ok(chain.reason);
      assert.equal(chain.brokenAt, 1);
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verification aggregates every chain and passes when nothing was tampered with', () => {
  const { dir, paths } = workspace();
  try {
    seed(paths);
    const plane = openControlPlane({ env: paths, key: KEY });
    try {
      const verification = plane.verify();
      assert.equal(verification.valid, true);
      assert.deepEqual(verification.unreadable, []);
      for (const chain of verification.chains) assert.equal(chain.valid, true);
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the control plane refuses to read the audit chain without a signing key', () => {
  const { dir, paths } = workspace();
  try {
    seed(paths);
    const plane = openControlPlane({ env: paths });
    try {
      const status = plane.status();
      assert.equal(status.state, 'degraded');
      const finding = status.findings.find(item => item.subsystem === 'audit-chain');
      assert.equal(finding.code, 'CONTROL_PLANE_AUDIT_KEY_MISSING');
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unconfigured subsystem is reported as absent without being a failure', () => {
  const { dir, paths } = workspace();
  try {
    seed(paths);
    const env = { ...paths };
    delete env.ETERNYX_QUEUE_PATH;
    const plane = openControlPlane({ env, key: KEY });
    try {
      const status = plane.status();
      assert.equal(status.state, 'healthy');
      const reported = status.subsystems.find(item => item.id === 'objective-queue');
      assert.equal(reported.configured, false);
      assert.equal(reported.present, false);
      assert.equal(status.totals.configured, SUBSYSTEMS.length - 1);
    } finally {
      plane.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scope that is not a principal scope is refused', () => {
  assert.throws(() => openControlPlane({ scope: { actor: 'local-operator' } }), /INVALID_CONTROL_PLANE_SCOPE/);
  assert.throws(() => openControlPlane({ scope: { actor: 'a b', tenant: 'local' } }), /INVALID_CONTROL_PLANE_SCOPE/);
});

test('the default scope is the local operator and is not a caller supplied label', () => {
  assert.deepEqual(DEFAULT_SCOPE, { actor: 'local-operator', tenant: 'local' });
});
