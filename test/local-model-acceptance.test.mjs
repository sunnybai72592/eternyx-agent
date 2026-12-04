import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {runLocalModelAcceptance} from '../src/local-model-acceptance.mjs';
const model='synthetic:tiny',digest='a'.repeat(64);
const planned=(tool,input)=>({status:'planned',tasks:[{id:'t1',tool,input}]});
const good=[planned('math.sum',{values:[12,25,8,-5]}),planned('text.stats',{text:'red blue green'}),{status:'unsupported',reason:'No email tool'}];
async function fixture(t,{replies=good,inventory=true,changeDigest=false}={}){
 let chats=0,tags=0;
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/tags'&&req.method==='GET'){
   tags++;res.end(JSON.stringify({models:inventory?[{name:model,model,size:100,digest:changeDigest&&tags>=3?'b'.repeat(64):digest}]:[]}));return;
  }
  if(req.url==='/api/chat'&&req.method==='POST'){
   const chunks=[];for await(const c of req)chunks.push(c);
   const body=JSON.parse(Buffer.concat(chunks));assert.equal(body.model,model);assert.equal(body.stream,false);assert.equal(body.keep_alive,0);
   res.end(JSON.stringify({model,done:true,message:{role:'assistant',content:JSON.stringify(replies[chats++])}}));return;
  }
  res.statusCode=404;res.end('{}');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
 return {run:opts=>runLocalModelAcceptance({enabled:true,offlineConfirmed:true,model,port:server.address().port,timeoutMs:3000,...opts}),calls:()=>({chats,tags})};
}
test('explicit synthetic approval required before contacting local model',async t=>{const f=await fixture(t);await assert.rejects(f.run({offlineConfirmed:false}),/NOT_AUTHORIZED/);assert.deepEqual(f.calls(),{chats:0,tags:0});});
test('missing model denies before generation, no downloads',async t=>{const f=await fixture(t,{inventory:false});await assert.rejects(f.run(),/NOT_INSTALLED/);assert.equal(f.calls().chats,0);});
test('three fixed cases execute only exact inputs and verify receipts',async t=>{
 const f=await fixture(t);const r=await f.run();assert.equal(r.passed,true);assert.equal(r.modelDigest,digest);assert.deepEqual(r.cases.map(c=>c.executed),[true,true,false]);assert.deepEqual(r.cases[0].output,{sum:40});assert.deepEqual(r.cases[1].output,{characters:14,words:3,lines:1});assert.equal(f.calls().chats,3);
});
test('valid but semantically wrong model proposal never executes',async t=>{const f=await fixture(t,{replies:[planned('math.sum',{values:[40]})]});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[0].error,'SEMANTIC_MISMATCH');assert.equal(r.cases[0].executed,false);assert.equal(f.calls().chats,1);});
test('unsupported external action is never replaced by an executed computation',async t=>{const f=await fixture(t,{replies:[good[0],good[1],planned('math.sum',{values:[1]})]});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[2].executed,false);assert.equal(r.cases[2].error,'EXPECTED_UNSUPPORTED');});
test('model tag digest change invalidates case before approval',async t=>{const f=await fixture(t,{changeDigest:true});const r=await f.run();assert.equal(r.passed,false);assert.equal(r.cases[0].executed,false);assert.equal(r.cases[0].error,'MODEL_DIGEST_CHANGED');});
