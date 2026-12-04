import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlanner} from '../src/planner.mjs';
import {createOllamaAdapter} from '../src/ollama.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
const valid={status:'planned',tasks:[{id:'t1',tool:'math.sum',input:{values:[12,25,8]}}]};
const stub=value=>({generate:async()=>JSON.stringify(value)});
test('validated plan preserves objective and never executes',async()=>{
 const p=await createPlanner(stub(valid)).plan('Add 12, 25 and 8');
 assert.deepEqual(p,{status:'awaiting_review',executed:false,mission:{objective:'Add 12, 25 and 8',tasks:valid.tasks}});
});
test('unsupported objective can be refused',async()=>assert.equal((await createPlanner(stub({status:'unsupported',reason:'No marketplace connector'})).plan('Manage shop')).executed,false));
test('invalid objective rejected before inference',async()=>{
 let calls=0;const p=createPlanner({generate:async()=>{calls++;}});
 for(const x of ['', ' '.repeat(4), 'x'.repeat(2001),null])await assert.rejects(p.plan(x),/INVALID_OBJECTIVE/);
 assert.equal(calls,0);
});
test('model output cannot grant permissions or replace objective',async()=>{
 for(const extra of [{approved:true},{objective:'different'},{resource:'production'}])await assert.rejects(createPlanner(stub({...valid,...extra})).plan('Add numbers'),/INVALID_MODEL_OUTPUT/);
});
test('unknown tools denied',async()=>{
 for(const tool of ['shell.exec','payments.send','cyber.scan'])await assert.rejects(createPlanner(stub({status:'planned',tasks:[{id:'x',tool,input:{}}]})).plan('test'),/TOOL_DENIED/);
});
test('invalid tool input denied',async()=>await assert.rejects(createPlanner(stub({status:'planned',tasks:[{id:'x',tool:'math.sum',input:{values:['2']}}]})).plan('test'),/INVALID_INPUT/));
test('malformed and oversized model output denied',async()=>{
 await assert.rejects(createPlanner({generate:async()=>'{bad'}).plan('test'),/INVALID_MODEL_JSON/);
 await assert.rejects(createPlanner({generate:async()=>'x'.repeat(262145)}).plan('test'),/INVALID_MODEL_OUTPUT/);
});
test('one outstanding plan per instance; recovers after failure',async()=>{
 let release;const p=createPlanner({generate:()=>new Promise(r=>{release=r;})});
 const first=p.plan('first');await assert.rejects(p.plan('second'),/PLANNER_BUSY/);release('bad');
 await assert.rejects(first,/INVALID_MODEL_JSON/);
 const third=p.plan('third');release(JSON.stringify(valid));assert.equal((await third).status,'awaiting_review');
});
test('local provider requires opt-in and rejects cloud model names',()=>{
 assert.throws(()=>createOllamaAdapter({model:'qwen2.5:0.5b'}),/LOCAL_MODEL_DISABLED/);
 for(const model of ['x:cloud','x-cloud:latest','http://bad','x'])assert.throws(()=>createOllamaAdapter({enabled:true,model}),/INVALID_LOCAL_MODEL/);
});
async function serverTest(handler,fn){
 const s=createServer(handler);s.listen(0,'127.0.0.1');await once(s,'listening');
 try{await fn(s.address().port);}finally{s.closeAllConnections();await new Promise(r=>s.close(r));}
}
const model='qwen2.5:0.5b';
const adapter=(port,timeoutMs=2000)=>createOllamaAdapter({enabled:true,model,port,timeoutMs});
const envelope=content=>JSON.stringify({model,done:true,message:{role:'assistant',content}});
test('actual loopback HTTP transport with synthetic model response',async()=>{
 await serverTest(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const b=JSON.parse(Buffer.concat(chunks));assert.equal(req.url,'/api/chat');assert.equal(req.method,'POST');assert.equal(b.model,model);assert.equal(b.stream,false);assert.equal(b.format,'json');assert.equal(b.messages[1].content,'Add numbers');assert.equal(b.options.num_predict,1024);
  res.end(envelope(JSON.stringify(valid)));
 },async port=>assert.equal((await createPlanner(adapter(port)).plan('Add numbers')).status,'awaiting_review'));
});
test('HTTP redirect not followed',async()=>serverTest((req,res)=>{res.writeHead(302,{Location:'http://example.com'});res.end();},async port=>await assert.rejects(createPlanner(adapter(port)).plan('test'),/MODEL_HTTP_ERROR/)));
test('oversized transport response denied',async()=>serverTest((req,res)=>res.end('x'.repeat(524289)),async port=>await assert.rejects(createPlanner(adapter(port)).plan('test'),/MODEL_RESPONSE_TOO_LARGE/)));
test('nonfinal provider response denied',async()=>serverTest((req,res)=>res.end(JSON.stringify({model,done:false,message:{role:'assistant',content:'{}'}})),async port=>await assert.rejects(createPlanner(adapter(port)).plan('test'),/INVALID_MODEL_RESPONSE/)));
test('bounded wall clock timeout',async()=>serverTest(()=>{},async port=>await assert.rejects(createPlanner(adapter(port,50)).plan('test'),/MODEL_TIMEOUT/)));
