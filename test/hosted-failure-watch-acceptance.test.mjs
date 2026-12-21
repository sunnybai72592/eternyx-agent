import test from 'node:test';
import assert from 'node:assert/strict';
import {runHostedFailureWatchAcceptance} from '../src/hosted-failure-watch-acceptance.mjs';
import {createHostedObservabilityStore} from '../src/hosted-observability.mjs';

const scope = {actor: 'acceptance-operator', tenant: 'acceptance-tenant'};

function fakeClient() {
  const state = {measurements: [], incidents: new Map()};
  const client = {
    state,
    async transaction(callback) {
      return callback(client);
    },
    async query(text, parameters = []) {
      if (text.includes('record_measurement')) {
        const [, , sloId, value, ok] = parameters;
        const seq = state.measurements.length + 1;
        const at = new Date(1700000000000 + seq * 1000).toISOString();
        state.measurements.push({seq, at, sloId, value: Number(value), ok: ok === true || ok === 't'});
        return {rows: [{measurement: JSON.stringify({seq, at, sloId, value: Number(value), ok: ok === true || ok === 't'})}]};
      }
      if (text.includes('declare_incident')) {
        const [, , id, title, severity, sloId] = parameters;
        const incident = {id, title, severity, sloId, state: 'declared', declaredAt: '2026-12-21T00:00:00.000Z'};
        state.incidents.set(id, incident);
        return {rows: [{incident: JSON.stringify(incident)}]};
      }
      if (text.includes('acknowledge_incident')) {
        const incident = state.incidents.get(parameters[2]);
        incident.state = 'acknowledged';
        return {rows: [{incident: JSON.stringify(incident)}]};
      }
      if (text.includes('mitigate_incident')) {
        const incident = state.incidents.get(parameters[2]);
        incident.state = 'mitigated';
        return {rows: [{incident: JSON.stringify(incident)}]};
      }
      if (text.includes('resolve_incident')) {
        const incident = state.incidents.get(parameters[2]);
        incident.state = 'resolved';
        incident.measurementSeq = state.measurements.length;
        return {rows: [{incident: JSON.stringify(incident)}]};
      }
      if (text.includes('eternyx_agent_lease.holders')) {
        return {rows: [{n: 1}]};
      }
      if (text.includes('verify_chain')) {
        return {rows: [{chain: JSON.stringify({valid: true, brokenAt: null, reason: null, entries: 2})}]};
      }
      if (text.includes('list_incidents')) {
        return {rows: [{incidents: JSON.stringify([...state.incidents.values()])}]};
      }
      if (text.includes('incident_timeline')) {
        return {rows: [{timeline: '[]'}]};
      }
      if (text.includes('FROM eternyx_agent_observability.measurements')) {
        const sloId = parameters[2];
        const rows = state.measurements.filter(entry => entry.sloId === sloId);
        return {rows: rows.map(entry => ({seq: entry.seq, at: entry.at, slo_id: entry.sloId, value: entry.value, ok: entry.ok ? 't' : 'f'}))};
      }
      if (text.includes('FROM eternyx_agent_observability.incidents')) {
        const id = parameters[0];
        const incident = state.incidents.get(id);
        if (!incident) return {rows: []};
        return {rows: [{id: incident.id, title: incident.title, severity: incident.severity, slo_id: incident.sloId, state: incident.state, declared_at: '2026-12-21T00:00:00.000Z'}]};
      }
      return {rows: []};
    },
    async close() {}
  };
  return client;
}

function fakeTraces() {
  const spans = [];
  let counter = 0;
  return {
    async begin({traceId, name, subsystem}) {
      counter += 1;
      const span = {spanId: 'span-' + counter, traceId, name, subsystem};
      spans.push(span);
      return span;
    },
    async end(spanId) {
      return {spanId};
    },
    async verify() {
      return {valid: true, brokenAt: null, reason: null, entries: spans.length};
    },
    async close() {}
  };
}

function fakeState() {
  const records = new Map();
  const key = ({sloId, cause}) => sloId + '|' + cause;
  return {
    async get(request) {
      const record = records.get(key(request));
      return record === undefined ? null : {...record};
    },
    async put(record) {
      records.set(key(record), {...record});
      return {...record};
    },
    async remove(request) {
      return records.delete(key(request));
    },
    async list() {
      return [...records.values()].map(record => ({...record}));
    },
    async close() {}
  };
}

function openers() {
  const client = fakeClient();
  return {
    openObservability: async () => createHostedObservabilityStore({client, scope}),
    openTraces: async () => fakeTraces(),
    openState: async () => fakeState()
  };
}

test('the hosted failure watch acceptance proves every hosted step with injected stores', async () => {
  const report = await runHostedFailureWatchAcceptance({...openers()});
  assert.deepEqual(report.checks, {
    hostedMeasurementTaken: true,
    hostedFaultDeclaredAnIncident: true,
    pageRaisedWithTheCause: true,
    durableDedupeSuppressesTheSecondSweep: true,
    hostedTraceChainVerifies: true,
    hostedIncidentChainVerifies: true,
    hostedWatchStateRecorded: true,
    recoveredFaultClosedItsIncident: true
  });
  assert.equal(report.status, 'passed');
  assert.equal(report.hostedVerified, true);
  assert.match(report.whatThisDoesNotClose, /P6 remains open/);
});

test('the hosted failure watch acceptance reports the reason it failed', async () => {
  const failing = openers();
  failing.openObservability = async () => {
    throw Error('CONNECTION_REFUSED');
  };
  const report = await runHostedFailureWatchAcceptance(failing);
  assert.equal(report.status, 'failed');
  assert.equal(report.hostedVerified, false);
  assert.deepEqual(report.reasons, ['CONNECTION_REFUSED']);
});
