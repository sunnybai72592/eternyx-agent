import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelGateway, scriptedGateway, functionGateway, MAX_GATEWAY_BYTES } from '../src/muse/model-gateway.mjs';
import { createHttpGatewayAdapter } from '../src/muse/gateway-adapter.mjs';

const plan = {
  objective: 'measure red blue',
  steps: [
    { id: 'step-1', kind: 'tool', title: 'Measure', tool: 'text.stats', input: { text: 'red blue' } },
    { id: 'step-2', kind: 'respond', title: 'Answer', text: 'Done.' }
  ]
};

function streamOf(chunks) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = encoder.encode(chunks[index++]);
          return { done: false, value };
        },
        async cancel() {}
      };
    }
  };
}

function adapter(overrides = {}) {
  return createHttpGatewayAdapter({
    endpoint: 'https://models.example/v1/plan',
    credential: 'secret-key',
    buildRequest: request => ({ body: { objective: request.objective } }),
    parsePlan: () => plan,
    fetchImpl: async () => ({ status: 200, body: streamOf(['{"plan":', 'true}']) }),
    ...overrides
  });
}

test('the adapter posts to the operator endpoint and returns a validated plan', async () => {
  const seen = [];
  const a = adapter({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return { status: 200, body: streamOf(['{"plan":true}']) };
    }
  });
  const gateway = createModelGateway({ adapter: a });
  const result = await gateway.propose({ objective: 'measure red blue' });
  assert.equal(result.steps.length, 2);
  assert.equal(seen[0].url, 'https://models.example/v1/plan');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.authorization, 'Bearer secret-key');
  assert.equal(JSON.parse(seen[0].init.body).objective, 'measure red blue');
});

test('the adapter streams its deltas and meters its bytes', async () => {
  const deltas = [];
  const a = adapter();
  const gateway = createModelGateway({ adapter: a, onDelta: delta => deltas.push(delta) });
  await gateway.propose({ objective: 'measure red blue' });
  assert.deepEqual(deltas, ['{"plan":', 'true}']);
  assert.ok(gateway.bytes() > 0);
  assert.equal(gateway.remainingBytes(), MAX_GATEWAY_BYTES - gateway.bytes());
});

test('the gateway refuses when the byte budget is exhausted', async () => {
  const a = adapter({
    fetchImpl: async () => ({ status: 200, body: streamOf(['x'.repeat(2000)]) })
  });
  const gateway = createModelGateway({ adapter: a, maxBytes: 1024 });
  await assert.rejects(() => gateway.propose({ objective: 'measure red blue' }), /MODEL_GATEWAY_BYTES_EXHAUSTED/);
});

test('the adapter refuses a response larger than its own limit', async () => {
  const a = adapter({
    maxBytes: 1024,
    fetchImpl: async () => ({ status: 200, body: streamOf(['x'.repeat(4096)]) })
  });
  const gateway = createModelGateway({ adapter: a });
  await assert.rejects(() => gateway.propose({ objective: 'measure red blue' }), /GATEWAY_RESPONSE_TOO_LARGE/);
});

test('the adapter refuses a plaintext endpoint and allows loopback', async () => {
  assert.throws(() => adapter({ endpoint: 'http://models.example/v1/plan' }), /GATEWAY_ENDPOINT_DENIED/);
  const loopback = adapter({ endpoint: 'http://127.0.0.1:9/v1/plan' });
  assert.equal(loopback.name, 'http');
});

test('the adapter refuses a credential it cannot resolve', async () => {
  const a = adapter({ credential: () => '' });
  const gateway = createModelGateway({ adapter: a });
  await assert.rejects(() => gateway.propose({ objective: 'measure red blue' }), /GATEWAY_CREDENTIAL_UNAVAILABLE/);
});

test('the adapter refuses a provider error and an unreachable provider', async () => {
  const failing = adapter({ fetchImpl: async () => ({ status: 500, body: streamOf([]) }) });
  await assert.rejects(() => createModelGateway({ adapter: failing }).propose({ objective: 'x' }), /GATEWAY_PROVIDER_ERROR/);
  const unreachable = adapter({ fetchImpl: async () => { throw Error('ECONNREFUSED'); } });
  await assert.rejects(() => createModelGateway({ adapter: unreachable }).propose({ objective: 'x' }), /GATEWAY_PROVIDER_UNREACHABLE/);
});

test('the adapter refuses an empty answer and a plan that is not a record', async () => {
  const empty = adapter({ fetchImpl: async () => ({ status: 200, body: streamOf([]) }) });
  await assert.rejects(() => createModelGateway({ adapter: empty }).propose({ objective: 'x' }), /GATEWAY_PROVIDER_EMPTY/);
  const notAPlan = adapter({ parsePlan: () => 'nope' });
  await assert.rejects(() => createModelGateway({ adapter: notAPlan }).propose({ objective: 'x' }), /GATEWAY_PLAN_INVALID/);
});

test('the gateway re-validates what the provider parsed', async () => {
  const bad = adapter({ parsePlan: () => ({ objective: 'x', steps: [{ id: 's1', kind: 'tool', title: 'T', tool: 'fs.read', input: {} }] }) });
  await assert.rejects(() => createModelGateway({ adapter: bad }).propose({ objective: 'x' }), /INVALID_PLAN_TERMINAL/);
});

test('the adapter refuses a configuration it cannot keep', () => {
  assert.throws(() => createHttpGatewayAdapter({}), /INVALID_GATEWAY_ADAPTER/);
  assert.throws(() => createHttpGatewayAdapter({ endpoint: 'not a url' }), /INVALID_GATEWAY_ADAPTER/);
  assert.throws(() => adapter({ endpoint: 'ftp://models.example' }), /GATEWAY_ENDPOINT_DENIED/);
  assert.throws(() => adapter({ method: 'GET' }), /INVALID_GATEWAY_ADAPTER/);
  assert.throws(() => adapter({ buildRequest: undefined }), /INVALID_GATEWAY_ADAPTER/);
  assert.throws(() => adapter({ timeoutMs: 10 }), /INVALID_GATEWAY_ADAPTER/);
  assert.throws(() => adapter({ headers: { 'Bad Header': 'x' } }), /INVALID_GATEWAY_ADAPTER/);
});

test('the credential never leaves the adapter', async () => {
  const seen = [];
  const a = adapter({
    fetchImpl: async (url, init) => {
      seen.push(init);
      return { status: 200, body: streamOf(['{"plan":true}']) };
    }
  });
  const gateway = createModelGateway({ adapter: a });
  const result = await gateway.propose({ objective: 'measure red blue' });
  assert.equal(JSON.stringify(result).includes('secret-key'), false);
  assert.equal(seen[0].headers.authorization, 'Bearer secret-key');
});

test('the gateway still counts a call and meters a byte budget it owns', async () => {
  const gateway = createModelGateway({ adapter: scriptedGateway([plan]), maxCalls: 1, maxBytes: 4096 });
  await gateway.propose({ objective: 'x' });
  assert.equal(gateway.calls(), 1);
  assert.equal(gateway.remaining(), 0);
  await assert.rejects(() => gateway.propose({ objective: 'x' }), /MODEL_GATEWAY_BUDGET_EXHAUSTED/);
});

test('the gateway refuses a delta that is not a string', async () => {
  const a = adapter({
    fetchImpl: async () => ({ status: 200, body: streamOf(['ok']) })
  });
  const gateway = createModelGateway({ adapter: { name: 'bad', propose: async (_request, meter) => { meter.stream(42); return plan; } } });
  await assert.rejects(() => gateway.propose({ objective: 'x' }), /MODEL_GATEWAY_INVALID_METER/);
  assert.ok(a);
});

test('the existing adapters still work', async () => {
  const scripted = createModelGateway({ adapter: scriptedGateway([plan]) });
  assert.equal((await scripted.propose({ objective: 'x' })).objective, 'measure red blue');
  const fn = createModelGateway({ adapter: functionGateway(() => plan, { name: 'fn' }) });
  assert.equal((await fn.propose({ objective: 'x' })).objective, 'measure red blue');
});
