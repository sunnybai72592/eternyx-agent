import { validatePlan } from './plan.mjs';

// The model gateway is the one seam a real model is plugged into.
//
// A Muse-class agent is model-agnostic: planning is a request to a gateway, and
// the gateway is the only thing that talks to a model provider. This module
// defines the contract and ships deterministic adapters. It contains no HTTP,
// no credential, no provider name and no prompt: those arrive in a later slice
// as an operator-supplied adapter, so nothing here silently enables egress.
//
// The contract is deliberately narrow. `propose(request)` receives a plain
// request and must return a plan that `validatePlan` accepts. The gateway
// wrapper enforces a hard call budget, counts an attempt even when the adapter
// throws, and refuses after `close()`. Model output is validated as untrusted
// data before it reaches the orchestrator.
//
// A gateway also meters what an adapter spent. An adapter that talks to a
// provider reports the bytes it received through the `meter` argument and
// streams its deltas through it, so a single gateway can hold a call budget
// and a byte budget at once and refuse before an unbounded response is read.

const deny = code => { throw Error(code); };
const label = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
export const MAX_GATEWAY_BYTES = 4194304;

// Wrap any adapter into the gateway contract. The adapter is operator code; it
// is trusted to be well-formed, not to be correct, so every plan it returns is
// re-validated here.
export function createModelGateway({ adapter, maxCalls = 32, maxBytes = MAX_GATEWAY_BYTES, onDelta = null } = {}) {
  if (adapter === null || typeof adapter !== 'object') deny('MODEL_GATEWAY_REQUIRED');
  if (!label(adapter.name) || typeof adapter.propose !== 'function') deny('INVALID_MODEL_GATEWAY');
  if (!integer(maxCalls, 1, 1024)) deny('INVALID_MODEL_GATEWAY');
  if (!integer(maxBytes, 1, MAX_GATEWAY_BYTES)) deny('INVALID_MODEL_GATEWAY');
  if (onDelta !== null && typeof onDelta !== 'function') deny('INVALID_MODEL_GATEWAY');
  let calls = 0;
  let bytes = 0;
  let closed = false;
  async function propose(request) {
    if (closed) deny('MODEL_GATEWAY_CLOSED');
    if (calls >= maxCalls) deny('MODEL_GATEWAY_BUDGET_EXHAUSTED');
    calls += 1;
    const meter = {
      calls: () => calls,
      bytes: () => bytes,
      report(count) {
        if (!integer(count, 0, MAX_GATEWAY_BYTES)) deny('MODEL_GATEWAY_INVALID_METER');
        bytes += count;
        if (bytes > maxBytes) deny('MODEL_GATEWAY_BYTES_EXHAUSTED');
        return bytes;
      },
      stream(delta) {
        if (typeof delta !== 'string') deny('MODEL_GATEWAY_INVALID_METER');
        if (onDelta !== null) onDelta(delta, { calls, bytes });
      }
    };
    const plan = await adapter.propose(request, meter);
    return validatePlan(plan);
  }
  return Object.freeze({
    name: adapter.name,
    propose,
    calls: () => calls,
    bytes: () => bytes,
    remaining: () => maxCalls - calls,
    remainingBytes: () => maxBytes - bytes,
    close: () => { closed = true; }
  });
}

// A deterministic adapter that returns a fixed sequence of plans. It is the
// test and demo adapter: no model, no network, the same output every run.
export function scriptedGateway(plans) {
  if (!Array.isArray(plans) || plans.length === 0) deny('INVALID_MODEL_GATEWAY');
  const queue = plans.map(plan => structuredClone(plan));
  let index = 0;
  return Object.freeze({
    name: 'scripted',
    async propose() {
      if (index >= queue.length) deny('MODEL_GATEWAY_EXHAUSTED');
      return structuredClone(queue[index++]);
    }
  });
}

// Adapt an operator-supplied function to the gateway contract. The function may
// be synchronous or asynchronous; it is the seam a future provider adapter or
// a scripted planner plugs into without the orchestrator changing.
export function functionGateway(fn, { name = 'function' } = {}) {
  if (typeof fn !== 'function') deny('INVALID_MODEL_GATEWAY');
  if (!label(name)) deny('INVALID_MODEL_GATEWAY');
  return Object.freeze({ name, propose: request => fn(request) });
}
