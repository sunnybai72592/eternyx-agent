import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {buildMigrations} from '../scripts/build-hosted-migration.mjs';
import {createHostedFailureTraceStore, HostedFailureTraceRefusal} from '../src/hosted-failure-trace.mjs';

function fakeClient() {
  const calls = [];
  const client = {
    calls,
    async transaction(callback) {
      await client.query('BEGIN');
      try {
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
    async query(text, parameters = []) {
      calls.push({text, parameters});
      if (text.includes('append_span')) return {rows: [{span: JSON.stringify({spanId: 'span-1', traceId: 'trace-1', parentId: null, name: 'gateway', subsystem: 'inference', at: '2026-12-21T00:00:00Z'})}]};
      if (text.includes('append_end')) return {rows: [{span_end: JSON.stringify({spanId: 'span-1', traceId: 'trace-1', name: 'gateway', subsystem: 'inference', at: '2026-12-21T00:00:00Z', endedAt: '2026-12-21T00:00:01Z', status: 'error', errorCode: 'PROVIDER_FAILED', detail: null})}]};
      if (text.includes('verify_scope')) return {rows: [{chain: JSON.stringify({valid: true, brokenAt: null, endsBrokenAt: null, entries: 1, ends: 1, headHash: 'a'.repeat(64)})}]};
      if (text.includes('count(*)::int')) return {rows: [{trace_id: 'trace-1', spans: 1}]};
      if (text.includes('SELECT seq,span_id')) return {rows: [{seq: 1, span_id: 'span-1', parent_id: null, name: 'gateway', subsystem: 'inference', at: '2026-12-21T00:00:00Z'}]};
      if (text.includes('SELECT e.seq')) return {rows: [{seq: 1, span_id: 'span-1', at: '2026-12-21T00:00:01Z', status: 'error', error_code: 'PROVIDER_FAILED', detail: null}]};
      return {rows: []};
    },
    async close() {
      client.closed = true;
    }
  };
  return client;
}

test('hosted failure trace migration is generated from the candidate', () => {
  const built = buildMigrations();
  const item = built.find(entry => entry.file === '20260106001300_hosted_failure_trace.sql');
  assert.ok(item);
  assert.equal(item.schema, 'eternyx_agent_trace');
  assert.match(item.sql, /CREATE SCHEMA eternyx_agent_trace/);
  assert.match(item.sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(item.sql, /app\.tenant_id/);
  assert.match(item.sql, /app\.actor_id/);
  assert.match(item.sql, /append_span/);
  assert.match(item.sql, /append_end/);
  assert.match(item.sql, /detail/);
  assert.match(item.sql, /FAILURE_TRACE_APPEND_ONLY/);
});

test('hosted failure trace adapter binds every operation to actor and tenant', async () => {
  const client = fakeClient();
  const store = createHostedFailureTraceStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  await store.begin({traceId: 'trace-1', name: 'gateway', subsystem: 'inference'});
  await store.end('span-1', {status: 'error', errorCode: 'PROVIDER_FAILED'});
  const trace = await store.trace('trace-1');
  const verification = await store.verify();
  assert.equal(trace.rootCause.code, 'PROVIDER_FAILED');
  assert.equal(verification.valid, true);
  assert.equal(client.calls.filter(call => call.text.includes('set_config')).length, 8);
  assert.ok(client.calls.every(call => !call.parameters.some(value => value === undefined)));
  const append = client.calls.find(call => call.text.includes('append_span'));
  assert.deepEqual(append.parameters.slice(0, 2), ['tenant-a', 'operator-a']);
});

test('hosted failure trace adapter rejects invalid scope and arguments', async () => {
  const client = fakeClient();
  assert.throws(() => createHostedFailureTraceStore({client, scope: {actor: 'operator'}}), /INVALID_FAILURE_TRACE_SCOPE/);
  const store = createHostedFailureTraceStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  await assert.rejects(() => store.begin({traceId: 'bad trace', name: 'gateway', subsystem: 'inference'}), /INVALID_TRACE_ID/);
  await assert.rejects(() => store.end('span-1', {status: 'error'}), /INVALID_SPAN_ERROR_CODE/);
});

test('hosted failure trace database refusals preserve the postgres code', async () => {
  const client = fakeClient();
  client.query = async () => {
    const error = new Error('permission denied');
    error.code = '42501';
    throw error;
  };
  const store = createHostedFailureTraceStore({client, scope: {actor: 'operator-a', tenant: 'tenant-a'}});
  await assert.rejects(() => store.verify(), error => error instanceof HostedFailureTraceRefusal && error.code === '42501');
});

test('hosted failure trace candidate rejects cross-tenant writes with RLS', () => {
  const sql = readFileSync(join(process.cwd(), 'db', 'hosted-failure-trace-candidate.sql'), 'utf8');
  assert.match(sql, /WITH CHECK \(tenant_id = nullif\(current_setting\('app\.tenant_id', true\), ''\)/);
  assert.match(sql, /actor_id = nullif\(current_setting\('app\.actor_id', true\), ''\)/);
  assert.match(sql, /UNIQUE \(tenant_id, actor_id, span_id\)/);
});

test('hosted failure trace acceptance proves write, read, verification, and tenant denial', async () => {
  const {runHostedFailureTraceAcceptance} = await import('../src/hosted-failure-trace-acceptance.mjs');
  const open = async ({scope}) => {
    const own = scope.tenant.startsWith('p6trace-other-') ? false : true;
    return {
      async begin() {
        return {spanId: 'span-1'};
      },
      async end() {
        return {status: 'error', errorCode: 'HOSTED_TRACE_ACCEPTANCE'};
      },
      async trace() {
        if (!own) throw Error('TRACE_NOT_FOUND');
        return {spans: [{}], rootCause: {code: 'HOSTED_TRACE_ACCEPTANCE'}};
      },
      async verify() {
        return {valid: true, entries: 1, ends: 1};
      },
      async traces() {
        return own ? [{traceId: 'trace-1'}] : [];
      },
      async close() {}
    };
  };
  const report = await runHostedFailureTraceAcceptance({databaseUrl: 'postgres://rehearsal', open});
  assert.equal(report.status, 'passed');
  assert.equal(report.hostedVerified, true);
  assert.deepEqual(Object.values(report.checks), [true, true, true, true, true, true, true]);
});

