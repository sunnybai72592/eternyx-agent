import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openFailureTrace } from '../src/failure-trace.mjs';

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'eternyx-failure-trace-'));
  const store = openFailureTrace(join(dir, 'traces.sqlite'), {
    mode: 'offline-rehearsal',
    scope: { actor: 'local-operator', tenant: 'local' },
    clock: (() => { let t = 1700000000000; return () => (t += 1000); })()
  });
  return { store, dir };
}

test('a trace records the spans of one failure and names the cause', () => {
  const { store, dir } = open();
  try {
    const traceId = 'trace-one';
    const measure = store.begin({ traceId, name: 'objective.measure', subsystem: 'hosted-provider' });
    store.end(measure.spanId, { status: 'error', errorCode: 'HOSTED_PROVIDER_CONNECTION_ERROR', detail: 'the provider refused the call' });
    const page = store.begin({ traceId, name: 'page.deliver', subsystem: 'channel-delivery', parentId: measure.spanId });
    store.end(page.spanId, { status: 'ok' });

    const trace = store.trace(traceId);
    assert.equal(trace.spans.length, 2);
    assert.equal(trace.causeNamed, true);
    assert.equal(trace.rootCause.code, 'HOSTED_PROVIDER_CONNECTION_ERROR');
    assert.equal(trace.rootCause.subsystem, 'hosted-provider');
    assert.equal(trace.openSpans, 0);
    assert.equal(store.verify().valid, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the trace is append-only and its chain detects an edit', () => {
  const { store, dir } = open();
  const path = join(dir, 'traces.sqlite');
  try {
    const traceId = 'trace-two';
    const span = store.begin({ traceId, name: 'objective.measure', subsystem: 'audit-chain' });
    store.end(span.spanId, { status: 'error', errorCode: 'AUDIT_CHAIN_BROKEN' });

    const db = new DatabaseSync(path);
    assert.throws(() => db.prepare('UPDATE spans SET name=? WHERE trace_id=?').run('renamed', traceId), /FAILURE_TRACE_APPEND_ONLY/);
    assert.throws(() => db.prepare('DELETE FROM spans WHERE trace_id=?').run(traceId), /FAILURE_TRACE_APPEND_ONLY/);
    db.exec('DROP TRIGGER span_no_update');
    db.prepare('UPDATE spans SET name=? WHERE trace_id=?').run('renamed', traceId);
    db.close();

    const verification = store.verify();
    assert.equal(verification.valid, false);
    assert.equal(verification.brokenAt, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a span that has ended cannot end again, and an error span must name its code', () => {
  const { store, dir } = open();
  try {
    const span = store.begin({ traceId: 'trace-three', name: 'objective.measure', subsystem: 'audit-chain' });
    store.end(span.spanId, { status: 'error', errorCode: 'AUDIT_CHAIN_BROKEN' });
    assert.throws(() => store.end(span.spanId, { status: 'ok' }), /SPAN_ALREADY_ENDED/);
    const other = store.begin({ traceId: 'trace-three', name: 'page.deliver', subsystem: 'channel-delivery' });
    assert.throws(() => store.end(other.spanId, { status: 'error' }), /INVALID_SPAN_ERROR_CODE/);
    assert.throws(() => store.end(other.spanId, { status: 'ok', errorCode: 'SOMETHING' }), /INVALID_SPAN_ERROR_CODE/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a trace carries a cause and never a value', () => {
  const { store, dir } = open();
  try {
    const span = store.begin({ traceId: 'trace-four', name: 'objective.measure', subsystem: 'audit-chain' });
    store.end(span.spanId, { status: 'error', errorCode: 'AUDIT_CHAIN_BROKEN', detail: 'the chain broke at entry 3' });
    const text = JSON.stringify(store.trace('trace-four'));
    assert.ok(!text.includes('password'));
    assert.ok(text.includes('the chain broke at entry 3'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
