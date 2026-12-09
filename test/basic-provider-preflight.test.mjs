import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBasicProvider } from '../src/basic-provider-preflight.mjs';
import { PROFILE } from '../src/openrouter-mock-transport.mjs';

const endpoint = { tag: 'meta', provider_name: 'Meta', status: 0, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools', 'tool_choice'] };
const check = (endpoints, id = PROFILE.model) => checkBasicProvider({ data: { id, endpoints } }).eligibleForProbe;

test('accept the pinned free tool-capable listing among unrelated endpoints', () => {
  assert.equal(check([{ tag: 'other' }, endpoint]), true);
});
test('reject unavailable, ambiguous, paid, unsupported or different routes', () => {
  for (const patch of [{ status: -1 }, { tag: 'other' }, { provider_name: 'Other' }, { pricing: {} },
    { pricing: { ...endpoint.pricing, request: '0.01' } }, { supported_parameters: ['tools'] }]) {
    assert.equal(check([{ ...endpoint, ...patch }]), false);
  }
  assert.equal(check([endpoint, endpoint]), false);
  assert.equal(check([endpoint], 'openrouter/auto'), false);
});
