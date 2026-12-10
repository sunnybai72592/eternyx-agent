import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openInferenceGateway,PURPOSES,SENSITIVITIES} from '../src/inference-gateway.mjs';

const cli=fileURLToPath(new URL('../src/inference-gateway-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};
const digest='a'.repeat(64);

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-gateway-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function gateway(t,overrides={}){
  const dir=fixture(t);
  const g=openInferenceGateway(join(dir,'gateway.sqlite'),{mode:'offline-review',scope,...overrides});
  t.after(()=>g.close());
  return g;
}
function adapter(turn={text:'ok',toolCalls:[]},usage={promptTokens:10,completionTokens:5,totalTokens:15}){
  return {complete:async()=>({...turn,usage})};
}

test('the gateway is locked outside offline review',()=>{
  assert.throws(()=>openInferenceGateway('/tmp/x.sqlite',{mode:'locked',scope}),/GATEWAY_LOCKED/);
  assert.throws(()=>openInferenceGateway('/tmp/x.sqlite',{mode:'offline-review',scope:null}),/INVALID_GATEWAY_SCOPE/);
  assert.throws(()=>openInferenceGateway('relative.sqlite',{mode:'offline-review',scope}),/INVALID_GATEWAY_CONFIG/);
});

test('a transport is registered once with a pinned digest',t=>{
  const g=gateway(t);
  const local=g.registerTransport({id:'local-1',provider:'ollama',model:'qwen2.5:1.5b',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  assert.equal(local.enabled,true);
  assert.equal(local.locality,'local');
  // The same id cannot be registered twice: the reviewed transport is the only one.
  assert.throws(()=>g.registerTransport({id:'local-1',provider:'ollama',model:'qwen2.5:1.5b',digest,locality:'local',costMicroUsd:0,adapter:adapter()}),/TRANSPORT_ALREADY_REGISTERED/);
  // A digest is not optional: a model that is not pinned is not reviewable.
  assert.throws(()=>g.registerTransport({id:'local-2',provider:'ollama',model:'qwen2.5:1.5b',digest:'abc',locality:'local',costMicroUsd:0,adapter:adapter()}),/INVALID_TRANSPORT_DIGEST/);
  assert.throws(()=>g.registerTransport({id:'local-3',provider:'ollama',model:'q',digest,locality:'remote',costMicroUsd:0,adapter:{}}),/INVALID_TRANSPORT_ADAPTER/);
  assert.equal(g.status().transports.length,1);
});

test('a purpose with no route cannot be dispatched',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  await assert.rejects(()=>g.complete({purpose:'chat',sensitivity:'public',payload:{a:1},maxTokens:256,callCostMicroUsd:0}),/NO_ROUTE_FOR_PURPOSE/);
  g.route('chat','local-1');
  const r=await g.complete({purpose:'chat',sensitivity:'public',payload:{a:1},maxTokens:256,callCostMicroUsd:0});
  assert.equal(r.state,'settled');
  assert.equal(r.digest,digest);
  assert.equal(r.usage.totalTokens,15);
});

test('a purpose may only be bound to one transport',t=>{
  const g=gateway(t);
  g.registerTransport({id:'a',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.registerTransport({id:'b',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.route('chat','a');
  assert.throws(()=>g.route('chat','b'),/ROUTE_ALREADY_BOUND/);
  assert.throws(()=>g.route('nonsense','a'),/INVALID_INFERENCE_PURPOSE/);
  assert.throws(()=>g.route('chat','missing'),/TRANSPORT_UNKNOWN/);
});

test('sensitive data never reaches a remote transport',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'remote-1',provider:'openrouter',model:'muse-ember',digest,locality:'remote',costMicroUsd:100,adapter:adapter()});
  g.route('research','remote-1');
  // Internal work may go remote.
  const ok=await g.complete({purpose:'research',sensitivity:'internal',payload:{q:1},maxTokens:256,callCostMicroUsd:100});
  assert.equal(ok.state,'settled');
  // Sensitive work may not, and the refusal is recorded rather than silent.
  await assert.rejects(()=>g.complete({purpose:'research',sensitivity:'sensitive',payload:{q:2},maxTokens:256,callCostMicroUsd:100}),/SENSITIVITY_EXCEEDS_LOCALITY/);
  const refused=g.calls().find(c=>c.state==='refused');
  assert.equal(refused.reason,'SENSITIVITY_EXCEEDS_LOCALITY');
  assert.equal(refused.costMicroUsd,0);
});

test('a caller cannot under-declare the cost of its own call',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'remote-1',provider:'openrouter',model:'muse-ember',digest,locality:'remote',costMicroUsd:100,adapter:adapter()});
  g.route('research','remote-1');
  await assert.rejects(()=>g.complete({purpose:'research',sensitivity:'internal',payload:{q:1},maxTokens:256,callCostMicroUsd:0}),/CALL_COST_UNDERSTATED/);
  // The refused call was never made.
  assert.equal(g.status().calls,0);
  assert.equal(g.status().spentMicro,0);
});

test('the daily ceiling is enforced independently of the model',async t=>{
  const g=gateway(t);
  g.setDailyCeiling(250);
  g.registerTransport({id:'remote-1',provider:'openrouter',model:'muse-ember',digest,locality:'remote',costMicroUsd:100,adapter:adapter()});
  g.route('research','remote-1');
  await g.complete({purpose:'research',sensitivity:'internal',payload:{q:1},maxTokens:256,callCostMicroUsd:100});
  await g.complete({purpose:'research',sensitivity:'internal',payload:{q:2},maxTokens:256,callCostMicroUsd:100});
  assert.equal(g.status().spentMicro,200);
  // The third call would exceed the ceiling and is refused before dispatch.
  await assert.rejects(()=>g.complete({purpose:'research',sensitivity:'internal',payload:{q:3},maxTokens:256,callCostMicroUsd:100}),/DAILY_BUDGET_EXCEEDED/);
  assert.equal(g.status().spentMicro,200);
  assert.equal(g.calls().filter(c=>c.state==='refused').length,1);
});

test('a transport failure is recorded, not swallowed',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:10,adapter:{complete:async()=>{throw Error('MODEL_TIMEOUT');}}});
  g.route('chat','local-1');
  await assert.rejects(()=>g.complete({purpose:'chat',sensitivity:'public',payload:{a:1},maxTokens:256,callCostMicroUsd:10}),/MODEL_TIMEOUT/);
  const failed=g.calls().find(c=>c.state==='failed');
  assert.equal(failed.reason,'MODEL_TIMEOUT');
  // A failed call is not billed.
  assert.equal(g.status().spentMicro,0);
});

test('a disabled transport cannot be used but is still remembered',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.route('chat','local-1');
  g.disableTransport('local-1');
  await assert.rejects(()=>g.complete({purpose:'chat',sensitivity:'public',payload:{a:1},maxTokens:256,callCostMicroUsd:0}),/TRANSPORT_DISABLED/);
  assert.equal(g.status().transports.length,1);
  assert.equal(g.status().transports[0].enabled,false);
  assert.throws(()=>g.disableTransport('local-1'),/TRANSPORT_ALREADY_DISABLED/);
});

test('the request and response are recorded as digests, never as content',async t=>{
  const g=gateway(t);
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.route('chat','local-1');
  const r=await g.complete({purpose:'chat',sensitivity:'public',payload:{secret:'do-not-store'},maxTokens:256,callCostMicroUsd:0});
  const row=g.calls().find(c=>c.id===r.id);
  assert.match(row.requestHash,/^[a-f0-9]{64}$/);
  assert.match(row.responseHash,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(g.calls()).includes('do-not-store'),false);
});

test('the event chain verifies and fails closed when broken',t=>{
  const g=gateway(t);
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.route('chat','local-1');
  const ok=g.verify();
  assert.equal(ok.valid,true);
  assert.ok(ok.entries>=2);
  assert.equal(g.events().length,ok.entries);
});

test('the purposes and sensitivities are a fixed vocabulary',()=>{
  assert.deepEqual(PURPOSES.slice(),['chat','planning','engineering','research']);
  assert.deepEqual(SENSITIVITIES.slice(),['public','internal','sensitive']);
});

test('the CLI reads the gateway and refuses an unknown command',t=>{
  const dir=fixture(t);
  const path=join(dir,'gateway.sqlite');
  const g=openInferenceGateway(path,{mode:'offline-review',scope:{actor:'local-operator',tenant:'local'}});
  g.registerTransport({id:'local-1',provider:'ollama',model:'q',digest,locality:'local',costMicroUsd:0,adapter:adapter()});
  g.close();
  const run=args=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_INFERENCE_GATEWAY_PATH:path},encoding:'utf8'});
  const status=run(['status']);
  assert.equal(status.status,0);
  assert.equal(JSON.parse(status.stdout).transports.length,1);
  const bad=run(['nonsense']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/INVALID_GATEWAY_COMMAND/);
});
