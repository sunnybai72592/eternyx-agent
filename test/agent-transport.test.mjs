import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createOllamaTransport } from '../src/ollama-transport.mjs';
import { createOpenAICompatibleTransport } from '../src/openai-compatible-transport.mjs';
import { toolDefinitions, buildRequest } from '../src/model-protocol.mjs';
import { toolCatalog } from '../src/core.mjs';

// A fake model server. It records the exact request body so a test can
// assert what was sent, and replies with a declared payload.
async function fixture(t, reply) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push({ url: req.url, body, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(reply(body, seen.length)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  return { seen, port: server.address().port };
}

const request = () => buildRequest({
  system: 'You are a tool-using assistant.',
  messages: [{ role: 'user', content: 'count the whales' }],
  tools: toolDefinitions(toolCatalog()),
  maxTokens: 512
});

test('the Ollama transport is disabled unless explicitly enabled', () => {
  assert.throws(() => createOllamaTransport({ model: 'qwen2.5:1.5b' }), /LOCAL_MODEL_DISABLED/);
  assert.throws(() => createOllamaTransport({ enabled: true, model: 'cloud/model' }), /INVALID_LOCAL_MODEL/);
  assert.throws(() => createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: 0 }), /INVALID_PORT/);
});

test('the Ollama transport sends tools and does not request a JSON format', async t => {
  const f = await fixture(t, () => ({
    model: 'qwen2.5:1.5b', done: true,
    message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', function: { name: 'text.find', arguments: { text: 'a', query: 'a' } } }] }
  }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: f.port });
  const turn = await transport.complete(request());

  // `format:'json'` makes Ollama return the call as JSON text instead of a
  // native tool call, so it must never be combined with tools.
  assert.equal(f.seen[0].body.format, undefined);
  assert.equal(Array.isArray(f.seen[0].body.tools), true);
  assert.equal(f.seen[0].body.tools.length, 5);
  assert.equal(f.seen[0].body.stream, false);
  assert.equal(f.seen[0].url, '/api/chat');
  assert.equal(turn.toolCalls.length, 1);
  assert.equal(turn.toolCalls[0].name, 'text.find');
  assert.deepEqual(turn.toolCalls[0].arguments, { text: 'a', query: 'a' });
});

test('the Ollama transport requests a JSON format when no tools are offered', async t => {
  const f = await fixture(t, () => ({ model: 'qwen2.5:1.5b', done: true, message: { role: 'assistant', content: '{}' } }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: f.port });
  await transport.complete(buildRequest({ system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], maxTokens: 64 }));
  assert.equal(f.seen[0].body.format, 'json');
  assert.equal(f.seen[0].body.tools, undefined);
});

test('the Ollama transport rejects a response from a different model', async t => {
  const f = await fixture(t, () => ({ model: 'other-model', done: true, message: { role: 'assistant', content: '' } }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: f.port });
  await assert.rejects(transport.complete(request()), /INVALID_MODEL_RESPONSE/);
});

test('the Ollama transport rejects a truncated response', async t => {
  const f = await fixture(t, () => ({ model: 'qwen2.5:1.5b', done: true, done_reason: 'length', message: { role: 'assistant', content: '' } }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: f.port });
  await assert.rejects(transport.complete(request()), /INVALID_MODEL_RESPONSE/);
});

test('the Ollama transport rejects an oversized response', async t => {
  const f = await fixture(t, () => ({ model: 'qwen2.5:1.5b', done: true, message: { role: 'assistant', content: 'x'.repeat(2000000) } }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: f.port });
  await assert.rejects(transport.complete(request()), /MODEL_RESPONSE_TOO_LARGE/);
});

test('the Ollama transport reports an HTTP error without leaking the body', async t => {
  const server = http.createServer((req, res) => { res.statusCode = 500; res.end('internal detail'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  const transport = createOllamaTransport({ enabled: true, model: 'qwen2.5:1.5b', port: server.address().port });
  await assert.rejects(transport.complete(request()), /MODEL_HTTP_ERROR/);
});

test('the OpenAI-compatible transport is loopback only and disabled by default', () => {
  assert.throws(() => createOpenAICompatibleTransport({ model: 'm' }), /MODEL_TRANSPORT_DISABLED/);
  assert.throws(() => createOpenAICompatibleTransport({ enabled: true, model: 'm', host: 'example.com' }), /INVALID_HOST/);
  assert.throws(() => createOpenAICompatibleTransport({ enabled: true, model: 'm', host: '10.0.0.1' }), /INVALID_HOST/);
  assert.throws(() => createOpenAICompatibleTransport({ enabled: true, model: 'm', path: '/admin' }), /INVALID_PATH/);
});

test('the OpenAI-compatible transport parses string arguments and sends tool results', async t => {
  const f = await fixture(t, () => ({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'math.sum', arguments: '{"values":[1,2]}' } }] } }]
  }));
  const transport = createOpenAICompatibleTransport({ enabled: true, model: 'local-model', port: f.port });
  const turn = await transport.complete(request());
  assert.equal(turn.toolCalls.length, 1);
  assert.deepEqual(turn.toolCalls[0].arguments, { values: [1, 2] });
  assert.equal(f.seen[0].url, '/v1/chat/completions');
  assert.equal(f.seen[0].body.tools.length, 5);
  assert.equal(f.seen[0].body.stream, false);
});

test('the OpenAI-compatible transport sends a tool result bound to its call', async t => {
  const f = await fixture(t, () => ({ choices: [{ message: { role: 'assistant', content: 'done' } }] }));
  const transport = createOpenAICompatibleTransport({ enabled: true, model: 'local-model', port: f.port });
  await transport.complete(buildRequest({
    system: 's',
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: null, toolCalls: [{id:'call_1',name:'math.sum',arguments:{values:[1,2]}}] },
      { role: 'tool', content: '3', toolCallId: 'call_1', name: 'math.sum' }
    ],
    tools: [],
    maxTokens: 64
  }));
  const sent = f.seen[0].body.messages.find(m => m.role === 'tool');
  assert.equal(sent.tool_call_id, 'call_1');
  assert.equal(sent.content, '3');
});

test('the OpenAI-compatible transport rejects a malformed response', async t => {
  const f = await fixture(t, () => ({ choices: [{ message: { role: 'not-assistant' } }] }));
  const transport = createOpenAICompatibleTransport({ enabled: true, model: 'local-model', port: f.port });
  await assert.rejects(transport.complete(request()), /INVALID_MODEL_RESPONSE/);
});

test('both transports preserve assistant tool-call history on the wire',async t=>{
 const messages=[{role:'user',content:'x'},{role:'assistant',content:null,toolCalls:[{id:'call_1',name:'math.sum',arguments:{values:[1,2]}}]},{role:'tool',content:'3',toolCallId:'call_1',name:'math.sum'}];
 const req=buildRequest({system:'s',messages,tools:toolDefinitions(toolCatalog()),maxTokens:64});
 const f=await fixture(t,()=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:'done'}}]}));
 await createOpenAICompatibleTransport({enabled:true,model:'local-model',port:f.port}).complete(req);
 assert.deepEqual(f.seen[0].body.messages[2],{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'math.sum',arguments:'{"values":[1,2]}'}}]});
 assert.equal(f.seen[0].body.messages[3].tool_call_id,'call_1');
 const g=await fixture(t,()=>({model:'qwen2.5:1.5b',done:true,message:{role:'assistant',content:'done'}}));
 await createOllamaTransport({enabled:true,model:'qwen2.5:1.5b',port:g.port}).complete(req);
 assert.deepEqual(g.seen[0].body.messages[2],{role:'assistant',content:'',tool_calls:[{function:{name:'math.sum',arguments:{values:[1,2]}}}]});
 assert.equal(g.seen[0].body.messages[3].tool_name,'math.sum');
});
test('OpenAI-compatible transport rejects absent call ID and truncation',async t=>{
 const f=await fixture(t,()=>({choices:[{message:{role:'assistant',content:null,tool_calls:[{function:{name:'math.sum',arguments:'{"values":[1]}'}}]}}]}));
 await assert.rejects(createOpenAICompatibleTransport({enabled:true,model:'local-model',port:f.port}).complete(request()),/INVALID_MODEL_RESPONSE/);
 const g=await fixture(t,()=>({choices:[{finish_reason:'length',message:{role:'assistant',content:'partial'}}]}));
 await assert.rejects(createOpenAICompatibleTransport({enabled:true,model:'local-model',port:g.port}).complete(request()),/INVALID_MODEL_RESPONSE/);
});
