import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {analyzeParallelCounterfactuals,createParallelCounterfactualReview} from '../src/parallel-counterfactual.mjs';
import {analyzeCounterfactuals} from '../src/counterfactual-intelligence.mjs';
const option=(id,cost,value,required=false,dependsOn=[])=>({id,cost,value,required,dependsOn});
const fixture=()=>({baseline:{budget:5,options:[option('a',5,10),option('b',5,7)],conflicts:[]},scenarios:[{id:'stress',budget:5,overrides:[{id:'a',cost:5,value:1},{id:'b',cost:5,value:8}]}]});
const open=()=>createParallelCounterfactualReview({mode:'offline-review',scope:{actor:'owner',tenant:'local'}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('actual two-worker recursive search agrees on fragile baseline and robust winner',async()=>{
 const p=fixture(),r=await analyzeParallelCounterfactuals(p);
 assert.deepEqual(r.report,analyzeCounterfactuals(p));assert.deepEqual(r.report.best.selected,['b']);
 assert.deepEqual(r.verification.shards,[{shard:0,visited:2},{shard:1,visited:2}]);assert.equal(r.verification.robustRankingAgrees,true);
});
test('independent search agrees for constrained, infeasible and one-option worlds',async()=>{
 const p={baseline:{budget:6,options:[option('a',2,1,true),option('b',3,9,false,['a']),option('c',2,8,false,['a'])],conflicts:[['b','c']]},scenarios:[{id:'stress',budget:4,overrides:[]}]};
 for(const q of [p,{...p,scenarios:[{id:'stress',budget:1,overrides:[]}]},{baseline:{budget:0,options:[option('a',1,1)],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]}]){
  assert.deepEqual((await analyzeParallelCounterfactuals(q)).report,analyzeCounterfactuals(q));
 }
});
test('maximum bounded search covers every subset across both workers',async()=>{
 const p={baseline:{budget:14,options:Array.from({length:14},(_,i)=>option('o'+i,1,1)),conflicts:[]},scenarios:Array.from({length:5},(_,i)=>({id:'s'+i,budget:14,overrides:[]}))};
 const r=await analyzeParallelCounterfactuals(p);
 assert.equal(r.report.commonFeasibleCount,16384);assert.equal(r.report.best.selected.length,14);
 assert.deepEqual(r.verification.shards.map(s=>s.visited),[8192,8192]);
});
test('bounded worker timeout and cancellation reject without result',async()=>{
 await assert.rejects(analyzeParallelCounterfactuals(fixture(),{timeoutMs:1}),/TIMEOUT/);
 const c=new AbortController();const pending=analyzeParallelCounterfactuals(fixture(),{signal:c.signal});c.abort();
 await assert.rejects(pending,/CANCELLED|abort/i);
 await assert.rejects(analyzeParallelCounterfactuals(fixture(),{timeoutMs:0}),/INVALID_TIMEOUT/);
});
test('review is locked, exact, one-use and verifies tampered receipt independently',async()=>{
 assert.throws(()=>createParallelCounterfactualReview(),/LOCKED/);
 const r=open(),p=r.prepare(fixture());await assert.rejects(r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=await r.execute(approve(p));assert.equal(done.state,'completed');await assert.rejects(r.execute(approve(p)),/INACTIVE/);
 assert.equal(await r.verifyReceipt(done.result),true);
 const fake=structuredClone(done.result);fake.result.report.best.maxRegret=0;
 const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(await r.verifyReceipt(fake),false);
});
test('running cancellation retains running state until both workers are cleaned up',async()=>{
 const r=open(),p=r.prepare(fixture()),pending=r.execute(approve(p));
 assert.equal(r.inspect().state,'running');assert.equal(r.cancel().state,'running');
 await assert.rejects(r.execute(approve(p)),/INACTIVE/);
 const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);
});
