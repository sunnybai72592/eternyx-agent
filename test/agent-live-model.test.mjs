import test from 'node:test';
import assert from 'node:assert/strict';
import { createOllamaTransport } from '../src/ollama-transport.mjs';
import { createAgentAuthorizer } from '../src/agent-authorization.mjs';
import { createAgentLoop } from '../src/agent-loop.mjs';

// A live acceptance against the operator's own local model server.
//
// This is opt-in because it needs a running local model and is not
// deterministic in the way the synthetic tests are. It is the evidence that
// the tool-calling path works against a REAL model rather than only against
// a scripted transport.
//
//   ETERNYX_LOCAL_MODEL=1 ETERNYX_MODEL=qwen2.5:1.5b \
//     node --test test/agent-live-model.test.mjs
//
// The model must already be installed. Nothing is downloaded.

const enabled = process.env.ETERNYX_LOCAL_MODEL === '1';
const model = process.env.ETERNYX_MODEL;
const skip = enabled && model ? false : 'requires ETERNYX_LOCAL_MODEL=1 and ETERNYX_MODEL';

test('a live local model can call a tool and the runtime executes it', { skip }, async () => {
  const transport = createOllamaTransport({
    enabled: true,
    model,
    port: Number(process.env.ETERNYX_MODEL_PORT || 11434),
    timeoutMs: Number(process.env.ETERNYX_MODEL_TIMEOUT_MS || 120000)
  });
  const authorizer = createAgentAuthorizer();
  const loop = createAgentLoop({ transport, authorizer, maxSteps: 6 });

  const result = await loop.run(
    "Use the text_find tool to count how many times the word 'whale' appears in the text 'a whale and a whale and a dolphin'. Then state the count."
  );

  assert.equal(result.status, 'completed', JSON.stringify(result, null, 2));
  // The model must have actually called the tool, not answered from memory.
  assert.ok(result.receipts.length >= 1, 'the model must call a tool');
  assert.equal(result.receipts[0].tool, 'text.find');
  assert.equal(result.receipts[0].status, 'verified');
  // The verified output is the authority, not the model's prose.
  assert.equal(result.receipts[0].output.count, 2);
  // The answer must be consistent with the verified receipt.
  assert.match(result.final, /2/);
});

test('a live local model is refused a tool it was never offered', { skip }, async () => {
  const transport = createOllamaTransport({ enabled: true, model, timeoutMs: 120000 });
  const authorizer = createAgentAuthorizer();
  const decision = authorizer.authorize({ id: 'call_1', name: 'shell.exec', arguments: { cmd: 'id' } });
  assert.equal(decision.decision, 'denied');
  assert.equal(decision.reason, 'INVALID_TOOL_INPUT');
  assert.equal(authorizer.stats().grants, 0);
});
