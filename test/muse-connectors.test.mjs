import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defineConnector,
  createConnectorRegistry,
  verifyConnectorReceipt,
  assertConnectorRegistry,
  SIDE_EFFECTS,
  MAX_CONNECTORS,
  MAX_CAPABILITIES
} from '../src/muse/connectors.mjs';

const scope = { actor: 'alice', tenant: 'acme' };
const echoHandler = (scope, { capability, input }) => ({ capability, scope, echoed: input });

function manifest(overrides = {}) {
  return {
    id: 'calendar',
    title: 'Calendar',
    capabilities: [
      { name: 'calendar.list', sideEffect: 'read', description: 'List events.', scopes: ['calendar:read'] },
      { name: 'calendar.create', sideEffect: 'write', description: 'Create an event.', scopes: ['calendar:write'] }
    ],
    handler: echoHandler,
    ...overrides
  };
}
function registry(overrides = {}) {
  return createConnectorRegistry({ connectors: [defineConnector(manifest(overrides))] });
}

test('a manifest is validated, frozen and keeps its reviewed contract', () => {
  const connector = defineConnector(manifest());
  assert.equal(connector.id, 'calendar');
  assert.equal(connector.title, 'Calendar');
  assert.deepEqual(connector.capabilities.map(c => c.name), ['calendar.list', 'calendar.create']);
  assert.deepEqual(connector.capabilities[0].scopes, ['calendar:read']);
  assert.equal(Object.isFrozen(connector), true);
  assert.equal(Object.isFrozen(connector.capabilities), true);
  assert.equal(Object.isFrozen(connector.capabilities[0]), true);
  assert.deepEqual(SIDE_EFFECTS, ['read', 'write']);
});

test('a malformed manifest is refused', () => {
  assert.throws(() => defineConnector({}), /INVALID_CONNECTOR/);
  assert.throws(() => defineConnector(manifest({ id: 'bad id' })), /INVALID_CONNECTOR/);
  assert.throws(() => defineConnector(manifest({ title: '' })), /INVALID_CONNECTOR/);
  assert.throws(() => defineConnector(manifest({ handler: 'nope' })), /INVALID_CONNECTOR/);
  assert.throws(() => defineConnector(manifest({ capabilities: [] })), /INVALID_CONNECTOR/);
  assert.throws(() => defineConnector(manifest({ extra: true })), /INVALID_CONNECTOR/);
  const tooMany = Array.from({ length: MAX_CAPABILITIES + 1 }, (_, i) => ({ name: `a.b${i}`, sideEffect: 'read', description: 'x', scopes: [] }));
  assert.throws(() => defineConnector(manifest({ capabilities: tooMany })), /INVALID_CONNECTOR/);
});

test('a capability must be namespaced with a known side-effect class and scopes', () => {
  for (const capability of [
    { name: 'calendar', sideEffect: 'read', description: 'x', scopes: [] },
    { name: 'calendar.list', sideEffect: 'delete', description: 'x', scopes: [] },
    { name: 'calendar.list', sideEffect: 'read', description: '', scopes: [] },
    { name: 'calendar.list', sideEffect: 'read', description: 'x', scopes: ['Bad Scope'] },
    { name: 'calendar.list', sideEffect: 'read', description: 'x', scopes: ['a', 'a'] }
  ]) {
    assert.throws(() => defineConnector(manifest({ capabilities: [capability] })), /INVALID_CONNECTOR_CAPABILITY/);
  }
  const duplicate = manifest();
  duplicate.capabilities = [duplicate.capabilities[0], { ...duplicate.capabilities[1], name: 'calendar.list' }];
  assert.throws(() => defineConnector(duplicate), /INVALID_CONNECTOR_CAPABILITY/);
});

test('the registry refuses duplicate ids and duplicate capabilities', () => {
  assert.throws(() => createConnectorRegistry({ connectors: [defineConnector(manifest()), defineConnector(manifest())] }), /DUPLICATE_CONNECTOR/);
  const other = manifest({ id: 'mail', capabilities: [{ name: 'calendar.list', sideEffect: 'read', description: 'x', scopes: [] }] });
  assert.throws(() => createConnectorRegistry({ connectors: [defineConnector(manifest()), defineConnector(other)] }), /DUPLICATE_CAPABILITY/);
  assert.throws(() => createConnectorRegistry({ connectors: [] }), /INVALID_CONNECTOR_REGISTRY/);
  const tooMany = Array.from({ length: MAX_CONNECTORS + 1 }, (_, i) => defineConnector({ id: `c${i}`, title: 'x', capabilities: [{ name: `c${i}.read`, sideEffect: 'read', description: 'x', scopes: [] }], handler: echoHandler }));
  assert.throws(() => createConnectorRegistry({ connectors: tooMany }), /INVALID_CONNECTOR_REGISTRY/);
});

test('the registry answers supports and describe for exactly what it registered', () => {
  const r = registry();
  assert.equal(r.supports('calendar.list'), true);
  assert.equal(r.supports('calendar.create'), true);
  assert.equal(r.supports('calendar.delete'), false);
  assert.equal(r.supports(42), false);
  // The description of a capability names the content field a write stores,
  // so the outcome check can read back what the handler really stored.
  assert.deepEqual(r.describe('calendar.create'), { capability: 'calendar.create', connectorId: 'calendar', sideEffect: 'write', contentField: null });
  assert.equal(r.describe('calendar.delete'), null);
  assert.equal(Object.isFrozen(r.describe('calendar.list')), true);
});

test('the catalog is sorted, frozen and a defensive copy', () => {
  const r = registry();
  const first = r.catalog();
  assert.deepEqual(first.map(c => c.capability), ['calendar.create', 'calendar.list']);
  assert.equal(first[0].connectorId, 'calendar');
  assert.equal(first[1].sideEffect, 'read');
  assert.equal(Object.isFrozen(first), true);
  assert.notEqual(first, r.catalog());
  assert.deepEqual(r.catalog().map(c => c.capability), ['calendar.create', 'calendar.list']);
});

test('executing a read capability returns a verifiable receipt', async () => {
  const r = registry();
  const result = await r.execute(scope, 'calendar.list', { from: 'today' }, 'step-1');
  assert.equal(result.status, 'verified');
  const receipt = result.receipt;
  assert.equal(receipt.taskId, 'step-1');
  assert.equal(receipt.tool, 'calendar.list');
  assert.equal(receipt.connector, 'calendar');
  assert.equal(receipt.sideEffect, 'read');
  assert.equal(receipt.status, 'verified');
  assert.match(receipt.inputHash, /^[0-9a-f]{64}$/);
  assert.match(receipt.outputHash, /^[0-9a-f]{64}$/);
  assert.equal(receipt.output.capability, 'calendar.list');
  assert.deepEqual(receipt.output.echoed, { from: 'today' });
  assert.equal(verifyConnectorReceipt(receipt), true);
});

test('the handler sees the scope and a clone of the input', async () => {
  let received = null;
  const connector = defineConnector({
    id: 'notes',
    title: 'Notes',
    capabilities: [{ name: 'notes.add', sideEffect: 'read', description: 'Add.', scopes: [] }],
    handler: (seenScope, request) => { received = { seenScope, request }; request.input.nested.value = 999; return { ok: true }; }
  });
  const r = createConnectorRegistry({ connectors: [connector] });
  const input = { nested: { value: 1 } };
  await r.execute(scope, 'notes.add', input, 'step-1');
  assert.deepEqual(received.seenScope, scope);
  assert.equal(received.request.input.nested.value, 999);
  assert.equal(input.nested.value, 1);
});

test('an unregistered capability is refused, not executed', async () => {
  const r = registry();
  await assert.rejects(() => r.execute(scope, 'calendar.delete', {}, 'step-1'), /CONNECTOR_NOT_REGISTERED/);
});

test('a registry execution refuses a malformed scope, input or task id', async () => {
  const r = registry();
  await assert.rejects(() => r.execute({ actor: 'alice' }, 'calendar.list', {}, 'step-1'), /INVALID_CONNECTOR_SCOPE/);
  await assert.rejects(() => r.execute(scope, 'calendar.list', [1, 2], 'step-1'), /INVALID_CONNECTOR_INPUT/);
  await assert.rejects(() => r.execute(scope, 'calendar.list', {}, 'bad id'), /INVALID_CONNECTOR_INPUT/);
});

test('a throwing handler becomes a fixed denial, not a leaked message', async () => {
  const connector = defineConnector({
    id: 'broken',
    title: 'Broken',
    capabilities: [{ name: 'broken.run', sideEffect: 'read', description: 'x', scopes: [] }],
    handler: () => { throw Error('secret stack'); }
  });
  const r = createConnectorRegistry({ connectors: [connector] });
  await assert.rejects(() => r.execute(scope, 'broken.run', {}, 'step-1'), /CONNECTOR_EXECUTION_FAILED/);
});

test('an output that is not bounded JSON is refused', async () => {
  const make = handler => createConnectorRegistry({ connectors: [defineConnector({ id: 'c', title: 'C', capabilities: [{ name: 'c.run', sideEffect: 'read', description: 'x', scopes: [] }], handler })] });
  await assert.rejects(() => make(() => ({ n: 1n })).execute(scope, 'c.run', {}, 'step-1'), /INVALID_CONNECTOR_OUTPUT/);
  await assert.rejects(() => make(() => undefined).execute(scope, 'c.run', {}, 'step-1'), /INVALID_CONNECTOR_OUTPUT/);
  await assert.rejects(() => make(() => ({ big: 'x'.repeat(70000) })).execute(scope, 'c.run', {}, 'step-1'), /INVALID_CONNECTOR_OUTPUT/);
  const cyclic = {}; cyclic.self = cyclic;
  await assert.rejects(() => make(() => cyclic).execute(scope, 'c.run', {}, 'step-1'), /INVALID_CONNECTOR_OUTPUT/);
});

test('receipt verification rejects a tampered output or a wrong shape', async () => {
  const receipt = (await registry().execute(scope, 'calendar.list', { from: 'today' }, 'step-1')).receipt;
  assert.equal(verifyConnectorReceipt({ ...receipt, output: { tampered: true } }), false);
  assert.equal(verifyConnectorReceipt({ ...receipt, sideEffect: 'delete' }), false);
  assert.equal(verifyConnectorReceipt({ ...receipt, status: 'pending' }), false);
  assert.equal(verifyConnectorReceipt({ ...receipt, extra: true }), false);
  assert.equal(verifyConnectorReceipt(null), false);
});

test('a non-registry object is refused as a connector registry', () => {
  assert.throws(() => assertConnectorRegistry({}), /INVALID_CONNECTOR_REGISTRY/);
  assert.throws(() => assertConnectorRegistry({ catalog() {}, supports() {}, describe() {} }), /INVALID_CONNECTOR_REGISTRY/);
});
