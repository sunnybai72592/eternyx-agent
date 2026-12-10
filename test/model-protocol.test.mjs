import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMessage, validateTurn, snapshotTurn, parseToolCall, toolDefinitions,
  buildRequest, toolResultMessage
} from '../src/model-protocol.mjs';

test('a plain message carries exactly a role and content', () => {
  assert.equal(validateMessage({ role: 'user', content: 'hello' }), true);
  assert.throws(() => validateMessage({ role: 'user', content: 'hello', extra: 1 }), /INVALID_MESSAGE/);
  assert.throws(() => validateMessage({ role: 'developer', content: 'x' }), /INVALID_MESSAGE_ROLE/);
});

test('a tool message must name the call it answers', () => {
  assert.equal(validateMessage({ role: 'tool', content: '3', toolCallId: 'call_1', name: 'text.find' }), true);
  assert.throws(() => validateMessage({ role: 'tool', content: '3', toolCallId: 'call_1' }), /INVALID_MESSAGE/);
  assert.throws(() => validateMessage({ role: 'tool', content: '3', toolCallId: 'bad id', name: 'text.find' }), /INVALID_MESSAGE/);
});

test('a tool message may not carry a tool name with a path separator', () => {
  assert.throws(() => validateMessage({ role: 'tool', content: '3', toolCallId: 'call_1', name: '../etc/passwd' }), /INVALID_MESSAGE/);
  assert.throws(() => validateMessage({ role: 'tool', content: '3', toolCallId: 'call_1', name: 'a/b' }), /INVALID_MESSAGE/);
});

test('tool call arguments parse from an object or a JSON string', () => {
  assert.deepEqual(parseToolCall({ id: 'call_1', name: 'math.sum', arguments: { values: [1, 2] } }).arguments, { values: [1, 2] });
  assert.deepEqual(parseToolCall({ id: 'call_1', name: 'math.sum', arguments: '{"values":[1,2]}' }).arguments, { values: [1, 2] });
});

test('malformed tool arguments are denied rather than treated as empty', () => {
  assert.throws(() => parseToolCall({ id: 'call_1', name: 'math.sum', arguments: 'not json' }), /INVALID_TOOL_ARGUMENTS/);
  assert.throws(() => parseToolCall({ id: 'call_1', name: 'math.sum', arguments: '[1,2]' }), /INVALID_TOOL_ARGUMENTS/);
  assert.throws(() => parseToolCall({ id: 'call_1', name: 'math.sum', arguments: 'null' }), /INVALID_TOOL_ARGUMENTS/);
});

test('a tool name may be dotted but never a path or a program', () => {
  assert.equal(parseToolCall({ id: 'call_1', name: 'text.find', arguments: {} }).name, 'text.find');
  assert.throws(() => parseToolCall({ id: 'call_1', name: '../../bin/sh', arguments: {} }), /INVALID_TOOL_CALL/);
  assert.throws(() => parseToolCall({ id: 'call_1', name: 'rm -rf', arguments: {} }), /INVALID_TOOL_CALL/);
  assert.throws(() => parseToolCall({ id: 'call_1', name: 'a/b', arguments: {} }), /INVALID_TOOL_CALL/);
});

// The grammar check above only constrains the SHAPE of a name. Whether a
// name is actually registered is a separate question, answered by the
// registry through the authorizer. A bare program name is grammatically
// fine and is still refused, because it is not in the registry.
test('a grammatically valid but unregistered name is refused at authorization', async () => {
  const { createAgentAuthorizer } = await import('../src/agent-authorization.mjs');
  const decision = createAgentAuthorizer().authorize({ id: 'call_1', name: 'sh', arguments: { cmd: 'id' } });
  assert.equal(decision.decision, 'denied');
  assert.equal(decision.reason, 'INVALID_TOOL_INPUT');
});

test('a turn accepts at most eight calls with unique ids', () => {
  assert.equal(validateTurn({ text: null, toolCalls: [] }), true);
  const call = { id: 'call_1', name: 'math.sum', arguments: { values: [1] } };
  assert.equal(validateTurn({ text: 'x', toolCalls: [call] }), true);
  assert.throws(() => validateTurn({ text: null, toolCalls: [call, { ...call }] }), /DUPLICATE_TOOL_CALL_ID/);
  assert.throws(() => validateTurn({ text: null, toolCalls: Array.from({ length: 9 }, (_, i) => ({ ...call, id: `call_${i}` })) }), /TOO_MANY_TOOL_CALLS/);
});

test('a turn must be exactly a text and a call list', () => {
  assert.throws(() => validateTurn({ text: null, toolCalls: [], extra: 1 }), /INVALID_TURN/);
  assert.throws(() => validateTurn({ text: 5, toolCalls: [] }), /INVALID_TURN/);
});

test('tool definitions describe the catalog without extending it', () => {
  const defs = toolDefinitions([
    { name: 'math.sum', description: 'Sum integers.', inputSchema: { type: 'object' } }
  ]);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, 'math.sum');
  assert.deepEqual(Object.keys(defs[0]).sort(), ['description', 'name', 'parameters']);
});

test('a request is bounded in every direction', () => {
  const ok = buildRequest({
    system: 'sys',
    messages: [{ role: 'user', content: 'go' }],
    tools: [],
    maxTokens: 256
  });
  assert.equal(ok.messages.length, 1);
  assert.throws(() => buildRequest({ system: 'sys', messages: [], tools: [], maxTokens: 1 }), /INVALID_MAX_TOKENS/);
  assert.throws(() => buildRequest({ system: 'sys', messages: 'nope', tools: [], maxTokens: 256 }), /INVALID_MESSAGES/);
  assert.throws(() => buildRequest({ system: 'x'.repeat(10001), messages: [], tools: [], maxTokens: 256 }), /INVALID_SYSTEM_PROMPT/);
});

test('a tool result is bound to the call that produced it', () => {
  const call = { id: 'call_1', name: 'math.sum', arguments: { values: [1] } };
  const msg = toolResultMessage(call, { sum: 1 });
  assert.equal(msg.role, 'tool');
  assert.equal(msg.toolCallId, 'call_1');
  assert.equal(msg.name, 'math.sum');
  assert.equal(validateMessage(msg), true);
});

test('an oversized tool result is refused', () => {
  const call = { id: 'call_1', name: 'math.sum', arguments: { values: [1] } };
  assert.throws(() => toolResultMessage(call, 'x'.repeat(70000)), /TOOL_RESULT_TOO_LARGE/);
});

test('tool definitions own an immutable snapshot of nested schemas',()=>{
 const schema={type:'object',properties:{values:{type:'array',items:{type:'integer'}}}};
 const defs=toolDefinitions([{name:'math.sum',description:'Sum',inputSchema:schema}]);
 schema.properties.values.items.type='string';
 assert.equal(defs[0].parameters.properties.values.items.type,'integer');
 assert.throws(()=>{defs[0].parameters.properties.values.items.type='number';},TypeError);
});
test('outbound request history is detached, deeply frozen, and leaves caller inputs mutable',()=>{
 const args={values:[1,2]};
 const messages=[{role:'user',content:'go'},{role:'assistant',content:null,toolCalls:[{id:'c',name:'math.sum',arguments:args}]},{role:'tool',content:'3',toolCallId:'c',name:'math.sum'}];
 const tools=[{name:'math.sum',description:'Sum',parameters:{type:'object'}}];
 const req=buildRequest({system:'sys',messages,tools,maxTokens:256});
 args.values.push(4);
 tools[0].parameters.type='string';
 assert.deepEqual(req.messages[1].toolCalls[0].arguments.values,[1,2]);
 assert.equal(req.tools[0].parameters.type,'object');
 assert.throws(()=>req.messages[1].toolCalls[0].arguments.values.push(5),TypeError);
 assert.equal(Object.isFrozen(messages[0]),false);
});
test('request snapshots refuse sparse, cyclic, accessor and nonfinite data',()=>{
 const req=parameters=>buildRequest({system:'sys',messages:[],tools:[{name:'math.sum',description:'Sum',parameters}],maxTokens:256});
 const cyclic={};cyclic.self=cyclic;
 let reads=0;
 const accessor={get value(){reads++;return 1;}};
 for(const value of [Array(2),cyclic,accessor,{value:Infinity}])assert.throws(()=>req(value),/INVALID_REQUEST_DATA|REQUEST_DATA_LIMIT/);
 assert.equal(reads,0);
});
test('request limit rejects oversized aggregate history and tool count',()=>{
 assert.throws(()=>buildRequest({system:'sys',messages:Array.from({length:40},()=>({role:'user',content:'x'.repeat(65536)})),tools:[],maxTokens:256}),/REQUEST_DATA_LIMIT/);
 assert.throws(()=>buildRequest({system:'sys',messages:[],tools:Array(33).fill({}),maxTokens:256}),/INVALID_TOOLS/);
});

test('model turn snapshot refuses accessors without invoking them',()=>{
 let reads=0;
 const getter={get values(){reads++;return [1];}};
 const call={id:'c',name:'math.sum',arguments:getter};
 assert.throws(()=>snapshotTurn({text:null,toolCalls:[call]}),/INVALID_TOOL_ARGUMENTS/);
 assert.throws(()=>snapshotTurn({get text(){reads++;return null;},toolCalls:[]}),/INVALID_TOOL_ARGUMENTS/);
 assert.equal(reads,0);
});
test('model turn snapshot rejects sparse arrays, extra properties and hidden fields',()=>{
 const turn=values=>({text:null,toolCalls:[{id:'c',name:'math.sum',arguments:{values}}]});
 const extra=[1];extra.extra=2;
 const hidden=[1];Object.defineProperty(hidden,'0',{enumerable:false});
 for(const values of [Array(2),extra,hidden])assert.throws(()=>snapshotTurn(turn(values)),/INVALID_TOOL_ARGUMENTS/);
});
test('model turn snapshot rejects aggregate oversized strings including escaped bytes',()=>{
 const turn=values=>({text:null,toolCalls:[{id:'c',name:'math.sum',arguments:{values}}]});
 assert.throws(()=>snapshotTurn(turn(Array(5).fill('x'.repeat(65536)))),/TOOL_ARGUMENT_LIMIT/);
 assert.throws(()=>snapshotTurn(turn(['\\'.repeat(65536),'\\'.repeat(65536)])),/TOOL_ARGUMENT_LIMIT/);
});
test('model turn snapshot owns nested arguments without freezing caller objects',()=>{
 const values=[1,2];const raw={text:null,toolCalls:[{id:'c',name:'math.sum',arguments:{values}}]};
 const copy=snapshotTurn(raw);values.push(3);
 assert.deepEqual(copy.toolCalls[0].arguments.values,[1,2]);
 assert.equal(Object.isFrozen(values),false);
 assert.throws(()=>copy.toolCalls[0].arguments.values.push(4),TypeError);
});
