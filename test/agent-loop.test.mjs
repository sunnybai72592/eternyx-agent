import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentLoop, runDigest } from '../src/agent-loop.mjs';
import { createAgentAuthorizer } from '../src/agent-authorization.mjs';

// A scripted transport. It never performs inference: it replays the turns a
// test declares, so every assertion below is about the runtime's behaviour
// rather than about what a model happened to say.
function scripted(turns) {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      const turn = turns[Math.min(calls.length - 1, turns.length - 1)];
      if (typeof turn === 'string') throw new Error(turn);
      return turn;
    }
  };
}

const call = (id, name, args) => ({ id, name, arguments: args });

test('the model proposes a tool and the runtime executes it and verifies the receipt', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'math.sum', { values: [2, 3, 5] })] },
    { text: 'The sum is 10.', toolCalls: [] }
  ]);
  const authorizer = createAgentAuthorizer();
  const loop = createAgentLoop({ transport, authorizer });
  const result = await loop.run('add 2, 3 and 5');

  assert.equal(result.status, 'completed');
  assert.equal(result.final, 'The sum is 10.');
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].output.sum, 10);
  assert.equal(result.receipts[0].status, 'verified');
  assert.equal(result.refusals.length, 0);
});

test('an unknown tool is refused and never reaches the registry', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'shell.exec', { cmd: 'rm -rf /' })] },
    { text: 'I could not do that.', toolCalls: [] }
  ]);
  const authorizer = createAgentAuthorizer();
  const result = await createAgentLoop({ transport, authorizer }).run('do something dangerous');

  assert.equal(result.status, 'completed');
  assert.equal(result.receipts.length, 0);
  assert.equal(result.refusals.length, 1);
  assert.equal(result.refusals[0].tool, 'shell.exec');
  // A refused proposal must not consume a grant.
  assert.equal(authorizer.stats().grants, 0);
});

test('invalid arguments are refused before any grant is created', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'math.sum', { values: 'not an array' })] },
    { text: 'That input was not valid.', toolCalls: [] }
  ]);
  const authorizer = createAgentAuthorizer();
  const result = await createAgentLoop({ transport, authorizer }).run('sum nonsense');

  assert.equal(result.receipts.length, 0);
  assert.equal(result.refusals.length, 1);
  assert.equal(result.refusals[0].reason, 'INVALID_TOOL_INPUT');
  assert.equal(authorizer.stats().grants, 0);
});

test('a refused call is reported back to the model as a refusal', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'text.find', { text: 'abc', query: '' })] },
    { text: 'Understood.', toolCalls: [] }
  ]);
  const result = await createAgentLoop({ transport, authorizer: createAgentAuthorizer() }).run('search');
  assert.equal(result.status, 'completed');
  const second = transport.calls[1];
  const toolMsg = second.messages.find(m => m.role === 'tool');
  assert.ok(toolMsg, 'a tool result message must be sent back');
  assert.match(toolMsg.content, /REFUSED/);
});

test('the model is offered the registry tools and nothing else', async () => {
  const transport = scripted([{ text: 'done', toolCalls: [] }]);
  await createAgentLoop({ transport, authorizer: createAgentAuthorizer() }).run('hello');
  const offered = transport.calls[0].tools.map(t => t.name).sort();
  assert.deepEqual(offered, ['data.columnTotals', 'math.sum', 'math.summary', 'text.find', 'text.stats']);
  for (const tool of transport.calls[0].tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.parameters.type, 'object');
  }
});

test('the step ceiling stops the loop and the run is not reported as successful', async () => {
  const transport = scripted([
    ...Array.from({length:3},(_,i)=>({text:null,toolCalls:[call('call_'+i,'math.sum',{values:[1]})]}))
  ]);
  const result = await createAgentLoop({ transport, authorizer: createAgentAuthorizer(), maxSteps: 3 }).run('loop forever');
  assert.equal(result.status, 'incomplete');
  assert.equal(result.reason, 'STEP_LIMIT_REACHED');
  assert.equal(result.final, null);
  assert.equal(result.stepCount, 3);
});

test('a transport failure is a failed run, not a partial success', async () => {
  const transport = scripted(['MODEL_CONNECTION_ERROR']);
  const result = await createAgentLoop({ transport, authorizer: createAgentAuthorizer() }).run('go');
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'MODEL_CONNECTION_ERROR');
  assert.equal(result.final, null);
});

test('every executed call is recorded with its verified output hash', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'text.stats', { text: 'red blue green' })] },
    { text: 'ok', toolCalls: [] }
  ]);
  const result = await createAgentLoop({ transport, authorizer: createAgentAuthorizer() }).run('stats');
  const recorded = result.turns[0].calls[0];
  assert.equal(recorded.outcome, 'executed');
  assert.equal(recorded.status, 'verified');
  assert.match(recorded.outputHash, /^[0-9a-f]{64}$/);
  assert.equal(result.receipts[0].output.words, 3);
});

test('one grant is issued per executed call and never reused', async () => {
  const transport = scripted([
    { text: null, toolCalls: [call('call_1', 'math.sum', { values: [1] }), call('call_2', 'math.sum', { values: [2] })] },
    { text: 'done', toolCalls: [] }
  ]);
  const authorizer = createAgentAuthorizer();
  const result = await createAgentLoop({ transport, authorizer }).run('two sums');
  assert.equal(result.receipts.length, 2);
  assert.equal(authorizer.stats().grants, 2);
});

test('a run digest distinguishes two different runs', async () => {
  const a = await createAgentLoop({ transport: scripted([{ text: 'x', toolCalls: [] }]), authorizer: createAgentAuthorizer() }).run('same');
  const b = await createAgentLoop({ transport: scripted([{ text: 'y', toolCalls: [] }]), authorizer: createAgentAuthorizer() }).run('same');
  assert.notEqual(runDigest(a), runDigest(b));
  const c = await createAgentLoop({ transport: scripted([{ text: 'x', toolCalls: [] }]), authorizer: createAgentAuthorizer() }).run('same');
  assert.equal(runDigest(a), runDigest(c));
});

test('the loop refuses an empty objective and an unbounded step count', async () => {
  const loop = createAgentLoop({ transport: scripted([{ text: 'x', toolCalls: [] }]), authorizer: createAgentAuthorizer() });
  await assert.rejects(loop.run(''), /INVALID_OBJECTIVE/);
  await assert.rejects(loop.run('   '), /INVALID_OBJECTIVE/);
  assert.throws(() => createAgentLoop({ transport: null, authorizer: createAgentAuthorizer() }), /INVALID_TRANSPORT/);
  assert.throws(() => createAgentLoop({ transport: scripted([]), authorizer: null }), /INVALID_AUTHORIZER/);
  assert.throws(() => createAgentLoop({ transport: scripted([]), authorizer: createAgentAuthorizer(), maxSteps: 0 }), /INVALID_MAX_STEPS/);
});

test('trusted call guard fails closed on denial, exception or asynchronous response',async()=>{
 for(const callGuard of [()=>false,()=>{throw Error('guard failure')},async()=>true]){
  const transport=scripted([{text:null,toolCalls:[call('c','math.sum',{values:[1]})]},{text:'refused',toolCalls:[]}]);
  const authorizer=createAgentAuthorizer();
  const result=await createAgentLoop({transport,authorizer,callGuard}).run('sum');
  assert.equal(result.receipts.length,0);assert.equal(result.refusals[0].reason,'OBJECTIVE_CALL_DENIED');assert.equal(authorizer.stats().grants,0);
 }
});
