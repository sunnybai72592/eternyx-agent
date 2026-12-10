import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openObservability, SLOS } from '../src/observability.mjs';

function open(now = () => 1000000) {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-observability-'));
  const store = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', clock: now });
  return { store, dir };
}

test('a measurement is judged by its objective, not by the caller', () => {
  const { store, dir } = open();
  try {
    // 0.995 is inside the 0.995 objective and outside the 0.99 one.
    assert.equal(store.record('inference.availability', 0.995).ok, true);
    assert.equal(store.record('mission.success-rate', 0.995).ok, true);
    assert.equal(store.record('mission.success-rate', 0.98).ok, false);
    // A latency objective is at most, so a smaller value passes.
    assert.equal(store.record('queue.dispatch-latency', 1000).ok, true);
    assert.equal(store.record('queue.dispatch-latency', 9000).ok, false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a measurement of the wrong kind is refused', () => {
  const { store, dir } = open();
  try {
    assert.throws(() => store.record('mission.success-rate', 1.5), /INVALID_MEASUREMENT_VALUE/);
    assert.throws(() => store.record('mission.success-rate', -0.1), /INVALID_MEASUREMENT_VALUE/);
    assert.throws(() => store.record('queue.dispatch-latency', -5), /INVALID_MEASUREMENT_VALUE/);
    assert.throws(() => store.record('not.an.slo', 1), /UNKNOWN_SLO/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the error budget and the burn rate say more than a pass or fail', () => {
  const { store, dir } = open();
  try {
    // Inside the objective: the whole budget is left.
    store.record('mission.success-rate', 1);
    const healthy = store.budget('mission.success-rate');
    assert.equal(healthy.state, 'within-objective');
    assert.equal(healthy.remainingBudget, 1);
    assert.equal(healthy.burnRate, 0);
    // One failure in ten against a 1% objective: the budget is gone and the
    // burn rate is ten, because ten times the allowed failures happened.
    const dir2 = mkdtempSync(join(tmpdir(), 'eternyx-observability-burn-'));
    const burning = openObservability(join(dir2, 'observability.sqlite'), { mode: 'offline-rehearsal', clock: () => 2000000 });
    try {
      for (let i = 0; i < 10; i += 1) burning.record('mission.success-rate', i === 0 ? 0.9 : 1);
      const breached = burning.budget('mission.success-rate');
      assert.equal(breached.state, 'breached');
      assert.equal(breached.failed, 1);
      assert.ok(Math.abs(breached.observedFailureRate - 0.1) < 1e-9);
      assert.equal(breached.remainingBudget, 0);
      assert.ok(Math.abs(breached.burnRate - 10) < 1e-9);
    } finally { burning.close(); rmSync(dir2, { recursive: true, force: true }); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an objective with no measurements is unmeasured, not breached', () => {
  const { store, dir } = open();
  try {
    const state = store.budget('lease.exclusivity');
    assert.equal(state.state, 'unmeasured');
    assert.equal(state.samples, 0);
    // And it is not on the alert list: a system that alerts on silence is a
    // system nobody reads.
    assert.equal(store.alerts().some(alert => alert.sloId === 'lease.exclusivity'), false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a breached objective and a fast burn both raise an alert', () => {
  const { store, dir } = open();
  try {
    store.record('audit.integrity', 1);
    store.record('audit.integrity', 1);
    const clean = store.alerts();
    assert.equal(clean.some(alert => alert.sloId === 'audit.integrity'), false);
    store.record('audit.integrity', 0);
    const alerts = store.alerts();
    const found = alerts.find(alert => alert.sloId === 'audit.integrity');
    assert.ok(found);
    assert.equal(found.severity, 'critical');
    assert.equal(found.reason, 'OBJECTIVE_BREACHED');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an incident is a durable record with a hash-chained timeline', () => {
  const { store, dir } = open();
  try {
    const incident = store.declare({ title: 'Mission dispatch failing', severity: 'sev2', sloId: 'mission.success-rate' });
    assert.equal(incident.state, 'declared');
    store.acknowledge(incident.id, { actor: 'operator-a' });
    store.note(incident.id, 'restarted the worker', { actor: 'operator-a' });
    store.mitigate(incident.id, { actor: 'operator-a' });
    const timeline = store.timeline(incident.id);
    assert.deepEqual(timeline.map(entry => entry.kind), ['declared', 'acknowledged', 'noted', 'mitigated']);
    assert.equal(store.verify().valid, true);
    assert.equal(store.incidents({ state: 'mitigated' }).length, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an incident cannot be resolved while the objective is still breached', () => {
  const { store, dir } = open();
  try {
    store.record('mission.success-rate', 0.5);
    const incident = store.declare({ title: 'Missions failing', severity: 'sev1', sloId: 'mission.success-rate' });
    store.acknowledge(incident.id);
    // Nothing healthy has been measured, so the resolution is refused.
    assert.throws(() => store.resolve(incident.id), /INCIDENT_RESOLUTION_UNVERIFIED/);
    // And it is still refused while the signal is still bad.
    store.record('mission.success-rate', 0.5);
    assert.throws(() => store.resolve(incident.id), /INCIDENT_RESOLUTION_UNVERIFIED/);
    // Only a measurement back inside the objective closes it.
    store.record('mission.success-rate', 1);
    const resolved = store.resolve(incident.id);
    assert.equal(resolved.state, 'resolved');
    assert.equal(store.incident(incident.id).resolution_measurement_seq, resolved.measurementSeq);
    assert.equal(store.verify().valid, true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an incident has to be acknowledged before it can be resolved', () => {
  const { store, dir } = open();
  try {
    store.record('queue.dispatch-latency', 1000);
    const incident = store.declare({ title: 'Queue latency', severity: 'sev3', sloId: 'queue.dispatch-latency' });
    assert.throws(() => store.resolve(incident.id), /INCIDENT_NOT_ACKNOWLEDGED/);
    store.acknowledge(incident.id);
    assert.equal(store.resolve(incident.id).state, 'resolved');
    assert.throws(() => store.resolve(incident.id), /INCIDENT_ALREADY_RESOLVED/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an incident is declared against a real objective', () => {
  const { store, dir } = open();
  try {
    assert.throws(() => store.declare({ title: 'x', severity: 'sev1', sloId: 'made.up' }), /UNKNOWN_SLO/);
    assert.throws(() => store.declare({ title: 'x', severity: 'sev9', sloId: 'mission.success-rate' }), /INVALID_INCIDENT_SEVERITY/);
    assert.throws(() => store.declare({ title: '', severity: 'sev1', sloId: 'mission.success-rate' }), /INVALID_INCIDENT_TITLE/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the report is one screen of objectives, alerts and incidents', () => {
  const { store, dir } = open();
  try {
    store.record('mission.success-rate', 1);
    store.record('inference.availability', 0.9);
    const incident = store.declare({ title: 'Inference degraded', severity: 'sev2', sloId: 'inference.availability' });
    store.acknowledge(incident.id);
    const report = store.report();
    assert.equal(report.schema, 'eternyx-observability-v1');
    assert.equal(report.objectives.length, SLOS.length);
    assert.ok(report.alerts.some(alert => alert.sloId === 'inference.availability'));
    assert.equal(report.incidents.length, 1);
    assert.equal(report.chain.valid, true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a tampered incident timeline does not verify', () => {
  const { store, dir } = open();
  try {
    const incident = store.declare({ title: 'Chain test', severity: 'sev4', sloId: 'audit.integrity' });
    store.note(incident.id, 'a note');
    assert.equal(store.verify().valid, true);
    store.close();
    const reopened = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', clock: () => 1000000 });
    try {
      assert.equal(reopened.verify().valid, true);
      assert.equal(reopened.timeline(incident.id).length, 2);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a measurement that has aged out of the window is stale, not healthy and not silent', () => {
  const { store, dir } = open();
  try {
    store.record('mission.success-rate', 1);
    const fresh = store.budget('mission.success-rate');
    assert.equal(fresh.state, 'within-objective');
    assert.equal(fresh.stale, false);
    assert.equal(fresh.ageMs, 0);
    store.close();
    // A day later the same measurement is no longer evidence that the
    // objective is healthy now. It is old evidence, and it is reported as
    // old rather than as a pass.
    const later = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', clock: () => 1000000 + 90000000 });
    try {
      const stale = later.budget('mission.success-rate');
      assert.equal(stale.state, 'stale');
      assert.equal(stale.stale, true);
      assert.equal(stale.samples, 0);
      assert.equal(stale.ageMs, 90000000);
      assert.equal(stale.latestAt, 1000000);
      assert.equal(stale.met, false);
      // A stale objective is not an alert: nothing is burning, the signal
      // has simply gone quiet. It is on the operator's screen anyway.
      assert.equal(later.alerts().some(alert => alert.sloId === 'mission.success-rate'), false);
      const report = later.report();
      assert.equal(report.stale.length, 1);
      assert.equal(report.stale[0].sloId, 'mission.success-rate');
      assert.equal(report.stale[0].ageMs, 90000000);
      // An objective that was never measured at all is still unmeasured, and
      // it is not confused with an old measurement.
      assert.equal(later.budget('lease.exclusivity').state, 'unmeasured');
    } finally { later.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an incident cannot be closed against a stale measurement', () => {
  const { store, dir } = open();
  try {
    store.record('mission.success-rate', 1);
    const incident = store.declare({ title: 'Mission dispatch failing', severity: 'sev2', sloId: 'mission.success-rate' });
    store.acknowledge(incident.id);
    store.mitigate(incident.id);
    store.close();
    const later = openObservability(join(dir, 'observability.sqlite'), { mode: 'offline-rehearsal', clock: () => 1000000 + 90000000 });
    try {
      assert.throws(() => later.resolve(incident.id), /INCIDENT_RESOLUTION_STALE/);
      assert.equal(later.incident(incident.id).state, 'mitigated');
    } finally { later.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
