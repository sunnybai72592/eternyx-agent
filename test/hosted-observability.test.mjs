import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedObservabilityStore} from '../src/hosted-observability.mjs';

function fakeClient() {
  const calls = [];
  const client = {
    calls,
    async transaction(callback) {
      return callback(client);
    },
    async query(text, parameters = []) {
      calls.push({text, parameters});
      if (text.includes('record_measurement')) {
        return {rows: [{measurement: JSON.stringify({seq: 1, at: '2026-12-21T00:00:00.000Z', sloId: 'lease.exclusivity', value: 1, ok: true})}]};
      }
      if (text.includes('declare_incident')) {
        return {rows: [{incident: JSON.stringify({id: 'incident-1', title: 'Objective lease.exclusivity is outside its target', severity: 'sev2', sloId: 'lease.exclusivity', state: 'declared', declaredAt: '2026-12-21T00:00:00.000Z'})}]};
      }
      if (text.includes('acknowledge_incident')) {
        return {rows: [{incident: JSON.stringify({id: 'incident-1', state: 'acknowledged', acknowledgedAt: '2026-12-21T00:00:01.000Z'})}]};
      }
      if (text.includes('mitigate_incident')) {
        return {rows: [{incident: JSON.stringify({id: 'incident-1', state: 'mitigated', mitigatedAt: '2026-12-21T00:00:02.000Z'})}]};
      }
      if (text.includes('resolve_incident')) {
        return {rows: [{incident: JSON.stringify({id: 'incident-1', state: 'resolved', resolvedAt: '2026-12-21T00:00:03.000Z', measurementSeq: 7})}]};
      }
      if (text.includes('verify_chain')) {
        return {rows: [{chain: JSON.stringify({valid: true, brokenAt: null, reason: null, entries: 2})}]};
      }
      if (text.includes('list_incidents')) return {rows: [{incidents: '[]'}]};
      if (text.includes('incident_timeline')) return {rows: [{timeline: '[]'}]};
      if (text.includes('FROM eternyx_agent_observability.measurements')) {
        return {rows: [{seq: 3, at: '2026-12-21T00:00:00.000Z', slo_id: 'lease.exclusivity', value: 1, ok: 't'}]};
      }
      if (text.includes('FROM eternyx_agent_observability.incidents')) {
        return {rows: [{id: 'incident-1', title: 'Objective lease.exclusivity is outside its target', severity: 'sev2', slo_id: 'lease.exclusivity', state: 'declared', declared_at: '2026-12-21T00:00:00.000Z'}]};
      }
      return {rows: []};
    },
    async close() {
      client.closed = true;
    }
  };
  return client;
}

test('hosted observability records a measurement and computes the objective from it', async () => {
  const client = fakeClient();
  const store = createHostedObservabilityStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  const recorded = await store.record('lease.exclusivity', 1, {detail: {source: 'test'}});
  assert.equal(recorded.ok, true);
  assert.equal(recorded.target, 1);
  const save = client.calls.find(call => call.text.includes('record_measurement'));
  assert.deepEqual(save.parameters.slice(0, 3), ['tenant-a', 'operator-a', 'lease.exclusivity']);
  assert.equal(save.parameters[4], true);

  const budget = await store.budget('lease.exclusivity');
  assert.equal(budget.state, 'within-objective');
  assert.equal(budget.samples, 1);
  assert.equal(budget.failed, 0);
});

test('hosted observability declares and closes an incident through the database rules', async () => {
  const client = fakeClient();
  const store = createHostedObservabilityStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  const incident = await store.declare({title: 'Objective lease.exclusivity is outside its target', severity: 'sev2', sloId: 'lease.exclusivity'});
  assert.equal(incident.state, 'declared');
  assert.equal(incident.severity, 'sev2');
  const acknowledged = await store.acknowledge(incident.id);
  assert.equal(acknowledged.state, 'acknowledged');
  const mitigated = await store.mitigate(incident.id);
  assert.equal(mitigated.state, 'mitigated');
  const resolved = await store.resolve(incident.id);
  assert.equal(resolved.state, 'resolved');
  assert.equal(resolved.measurementSeq, 7);
});

test('hosted observability refuses an unknown objective and an invalid severity', async () => {
  const client = fakeClient();
  const store = createHostedObservabilityStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  assert.equal(store.objectives().length, 6);
  await assert.rejects(() => store.record('not.an.objective', 1), /UNKNOWN_SLO/);
  await assert.rejects(() => store.declare({title: 'broken', severity: 'sev9', sloId: 'lease.exclusivity'}), /INVALID_INCIDENT_SEVERITY/);
  await assert.rejects(() => store.record('lease.exclusivity', Number.NaN), /INVALID_MEASUREMENT_VALUE/);
});

test('hosted observability keeps the postgres refusal code', async () => {
  const client = fakeClient();
  client.query = async () => {
    const error = new Error('INCIDENT_NOT_FOUND');
    error.code = 'P0001';
    throw error;
  };
  const store = createHostedObservabilityStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  await assert.rejects(() => store.incident('incident-1'), error => error.name === 'HostedObservabilityRefusal' && error.message === 'INCIDENT_NOT_FOUND');
});
