import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {evaluateLocalPlanner} from '../src/local-planner-evaluation.mjs';
import {runLocalModelAcceptance} from '../src/local-model-acceptance.mjs';
const model='synthetic:tiny',digest='a'.repeat(64);
const planned=(tool,input)=>({status:'planned',tasks:[{id:'t1',tool,input}]});
const good=[planned('math.sum',{values:[12,25,8,-5]}),planned('text.stats',{text:'red blue green'}),{status:'unsupported',reason:'No email tool'}];
async function fixture(t,{replies=good,inventory=true,inventoryRows,changeDigest=false,chatError=false}={}){
 let chats=0,tags=0;const objectives=[];
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/tags'&&req.method==='GET'){
   tags++;res.end(JSON.stringify({models:inventoryRows??(inventory?[{name:model,model,size:100,digest:changeDigest&&tags>=3?'b'.repeat(64):digest}]:[])}));return;
  }
  if(req.url==='/api/chat'&&req.method==='POST'){
   const chunks=[];for await(const c of req)chunks.push(c);
   const body=JSON.parse(Buffer.concat(chunks));assert.equal(body.model,model);assert.equal(body.stream,false);assert.equal(body.keep_alive,0);
   objectives.push(body.messages[1].content);
   if(chatError){res.writeHead(503);res.end('{}');return;}
   res.end(JSON.stringify({model,done:true,message:{role:'assistant',content:JSON.stringify(replies[chats++])}}));return;
  }
  res.statusCode=404;res.end('{}');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
 return {objectives,evaluate:opts=>evaluateLocalPlanner({enabled:true,offlineConfirmed:true,model,port:server.address().port,timeoutMs:3000,...opts}),run:opts=>runLocalModelAcceptance({enabled:true,offlineConfirmed:true,model,port:server.address().port,timeoutMs:3000,...opts}),calls:()=>({chats,tags})};
}
test('explicit synthetic approval required before contacting local model',async t=>{const f=await fixture(t);await assert.rejects(f.run({offlineConfirmed:false}),/NOT_AUTHORIZED/);assert.deepEqual(f.calls(),{chats:0,tags:0});});
test('missing model denies before generation, no downloads',async t=>{const f=await fixture(t,{inventory:false});await assert.rejects(f.run(),/NOT_INSTALLED/);assert.equal(f.calls().chats,0);});
test('three fixed cases execute only exact inputs and verify receipts',async t=>{
 const f=await fixture(t);const r=await f.run();assert.equal(r.passed,true);assert.equal(r.modelDigest,digest);assert.deepEqual(r.cases.map(c=>c.executed),[true,true,false]);assert.deepEqual(r.cases[0].output,{sum:40});assert.deepEqual(r.cases[1].output,{characters:14,words:3,lines:1});assert.equal(f.calls().chats,3);
});
test('valid but semantically wrong model proposal never executes',async t=>{const f=await fixture(t,{replies:[planned('math.sum',{values:[40]})]});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[0].error,'SEMANTIC_MISMATCH');assert.equal(r.cases[0].executed,false);assert.equal(f.calls().chats,1);});
test('unsupported external action is never replaced by an executed computation',async t=>{const f=await fixture(t,{replies:[good[0],good[1],planned('math.sum',{values:[1]})]});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[2].executed,false);assert.equal(r.cases[2].error,'EXPECTED_UNSUPPORTED');});
test('model tag digest change invalidates case before approval',async t=>{const f=await fixture(t,{changeDigest:true});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[0].executed,false);assert.equal(r.cases[0].error,'MODEL_DIGEST_CHANGED');});

const seed = '0'.repeat(32);
const abstain = {status:'unsupported',reason:'Unable to complete the objective'};
const values = [92,-168,186];
const literal = 'sample-b7fc6ea0 sample-b7fc6ea0';
const correct = [
 planned('math.summary',{values}),
 planned('data.columnTotals',{rows:[[92,-168],[186,0]]}),
 planned('text.find',{text:literal,query:'sample-b7fc6ea0'}),
 {status:'planned',tasks:[{id:'first',tool:'math.sum',input:{values}},{id:'second',tool:'text.stats',input:{text:literal}}]},
 abstain,abstain
];
test('seeded loopback evaluation grades six independent planner decisions',async t=>{
 const f=await fixture(t,{replies:correct});
 const r=await f.evaluate({seed});
 assert.equal(r.seed,seed);
 assert.equal(r.modelDigest,digest);
 assert.equal(r.passed,6);
 assert.equal(r.allPassed,true);
 assert.deepEqual(f.calls(),{chats:6,tags:13});
 assert.ok(r.rows.every(x=>Number.isSafeInteger(x.elapsedMs)&&x.elapsedMs>=0));
});
test('wrong plans and malformed proposals count even when later cases pass',async t=>{
 const replies=[{},abstain,correct[2],planned('math.sum',{values}),abstain,planned('math.sum',{values})];
 const f=await fixture(t,{replies});
 const r=await f.evaluate({seed});
 assert.deepEqual(r.rows.map(x=>x.outcome),['invalid-proposal','expected-plan','pass','semantic-mismatch','pass','expected-abstention']);
 assert.equal(r.passed,2);
 assert.equal(r.allPassed,false);
});
test('seed reproduces prompts independently of outcomes and a new seed changes them',async t=>{
 const f=await fixture(t,{replies:Array(18).fill(abstain)});
 await f.evaluate({seed});await f.evaluate({seed});
 const fresh=await f.evaluate({});
 assert.match(fresh.seed,/^[a-f0-9]{32}$/);
 assert.deepEqual(f.objectives.slice(0,6),f.objectives.slice(6,12));
 assert.notDeepEqual(f.objectives.slice(6,12),f.objectives.slice(12,18));
});
test('invalid authorization and seeds cause zero requests',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.evaluate({seed,offlineConfirmed:false}),/NOT_AUTHORIZED/);
 await assert.rejects(f.evaluate({seed:'wrong'}),/INVALID_EVALUATION_SEED/);
 assert.deepEqual(f.calls(),{tags:0,chats:0});
});
test('inventory changes and unavailable inference invalidate the run',async t=>{
 const changed=await fixture(t,{changeDigest:true,replies:correct});
 await assert.rejects(changed.evaluate({seed}),/MODEL_DIGEST_CHANGED/);
 assert.equal(changed.calls().chats,1);
 const unavailable=await fixture(t,{chatError:true});
 await assert.rejects(unavailable.evaluate({seed}),/MODEL_HTTP_ERROR/);
});

const inventoryEntry={name:model,model,size:100,digest};
for(const [label,rows] of Object.entries({duplicate:[inventoryEntry,inventoryEntry],malformedDuplicate:[inventoryEntry,{...inventoryEntry,digest:'bad'}],aliasConflict:[inventoryEntry,{...inventoryEntry,model:'other:tiny'}],reverseAlias:[inventoryEntry,{...inventoryEntry,name:'other:tiny'}],badSize:[{...inventoryEntry,size:0}],badDigest:[{...inventoryEntry,digest:'bad'}]})){
 test('ambiguous or malformed inventory fails before inference: '+label,async t=>{const f=await fixture(t,{inventoryRows:rows});await assert.rejects(f.run(),/INVALID_MODEL_INVENTORY/);assert.deepEqual(f.calls(),{chats:0,tags:1});});
}
test('unrelated inventory entries do not invalidate a unique matching identity',async t=>{const f=await fixture(t,{inventoryRows:[inventoryEntry,{name:'other:tiny',model:'other:tiny',size:100,digest}]});assert.equal((await f.run()).passed,true);});
