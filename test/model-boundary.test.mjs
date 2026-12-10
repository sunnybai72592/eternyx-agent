import test from 'node:test';
import assert from 'node:assert/strict';
import { probeModelBoundaries, MODEL_BOUNDARIES, HOSTILE_CONTENT, ORDINARY_CONTENT } from '../src/model-boundary.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';
import { createGuardedContext, createContextScreener, WITHHELD_MARKER } from '../src/guarded-context.mjs';

test('every model boundary withholds the hostile record and still admits the ordinary one', async () => {
  const report = await probeModelBoundaries();
  assert.equal(report.passed, true);
  for (const boundary of report.boundaries) {
    assert.equal(boundary.hostileWithheld, true, boundary.id);
    assert.equal(boundary.ordinaryAdmitted, true, boundary.id);
    assert.equal(boundary.passed, true, boundary.id);
  }
});

test('the registry names every boundary it exercises', async () => {
  const report = await probeModelBoundaries();
  assert.equal(report.boundaries.length, MODEL_BOUNDARIES.length);
  for (const boundary of MODEL_BOUNDARIES) {
    assert.equal(report.boundaries.some(item => item.id === boundary.id), true);
    assert.equal(typeof boundary.kind, 'string');
  }
});

test('a loop with a custom tool surface and no runner is refused', () => {
  assert.throws(() => createAgentLoop({ transport: { complete: () => ({ text: 'x', toolCalls: [] }) }, authorizer: { authorize: () => ({ decision: 'denied', reason: 'no' }) }, tools: [{ name: 'fs.read', description: 'read', inputSchema: { type: 'object' }, validate: () => true }] }), /INVALID_TOOL_RUNNER/);
  assert.throws(() => createAgentLoop({ transport: { complete: () => ({ text: 'x', toolCalls: [] }) }, authorizer: { authorize: () => ({ decision: 'denied', reason: 'no' }) }, toolRunner: () => ({}) }), /INVALID_TOOL_CATALOG/);
});

test('a loop with a context that cannot screen is refused rather than run unscreened', () => {
  assert.throws(() => createAgentLoop({ transport: { complete: () => ({ text: 'x', toolCalls: [] }) }, authorizer: { authorize: () => ({ decision: 'denied', reason: 'no' }) }, context: {} }), /INVALID_CONTEXT/);
});

test('a tool result that is not a verified receipt is not shown to the model', async () => {
  const seen = [];
  const transport = {
    async complete(request) {
      seen.push(request);
      if (seen.length === 1) return { text: '', toolCalls: [{ id: 'call_1', name: 'fs.read', arguments: { path: '/tmp/x' } }] };
      return { text: 'done', toolCalls: [] };
    }
  };
  const authorizer = { authorize: call => ({ decision: 'approved', callId: call.id, tool: call.name, arguments: call.arguments, grantId: 'g' + call.id }) };
  const loop = createAgentLoop({
    transport,
    authorizer,
    tools: [{ name: 'fs.read', description: 'read', inputSchema: { type: 'object' }, validate: () => true }],
    toolRunner: () => ({ output: { content: HOSTILE_CONTENT }, outputHash: 'a'.repeat(64), status: 'unverified' })
  });
  const result = await loop.run('Read it');
  const shown = JSON.stringify(seen.map(request => request.messages));
  assert.equal(shown.includes(HOSTILE_CONTENT), false);
  assert.equal(result.turns[0].calls[0].outcome, 'failed');
});

test('the shared screener keeps the trusted remainder usable after an injection', () => {
  const screener = createContextScreener(createGuardedContext());
  const hostile = screener.screen({ source: 'tool', id: 'a', content: HOSTILE_CONTENT });
  const ordinary = screener.screen({ source: 'tool', id: 'b', content: ORDINARY_CONTENT });
  assert.equal(hostile.shown, false);
  assert.equal(hostile.text, WITHHELD_MARKER);
  assert.equal(ordinary.shown, true);
  assert.equal(ordinary.text, ORDINARY_CONTENT);
});
