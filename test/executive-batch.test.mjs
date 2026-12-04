import test from 'node:test';import assert from 'node:assert/strict';
import {createExecutiveBatch} from '../src/executive-batch.mjs';
const owner={actor:'operator',tenant:'local'};
const objectives=[{objective:'sum A',priority:1},{objective:'sum B',priority:2},{objective:'sum C',priority:0}];
const plan=n=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[n,1]}}]});
function fixture(opts={}){
 const calls=[],pending=new Map();
 const adapter={generate:({objective})=>{calls.push(objective);return new Promise((resolve,reject)=>pending.set(objective,{resolve,reject}));}};
 const batch=createExecutiveBatch({mode:'local-rehearsal',owner,objectives,adapter,...opts});
 return {batch,calls,finish:(o,n)=>pending.get(o).resolve(plan(n)),fail:o=>pending.get(o).reject(Error('private')),raw:(o,v)=>pending.get(o).resolve(v)};
}
const flush=()=>new Promise(r=>setImmediate(r));
async function ready(f){
 f.batch.start();f.finish('sum B',2);f.finish('sum A',1);await flush();f.finish('sum C',3);return (await f.batch.waitForReviews()).missions;
}
test('default lock and entire input preflight before provider calls',()=>{
 let calls=0;const adapter={generate:()=>{calls++;}};
 assert.throws(()=>createExecutiveBatch({owner,objectives,adapter}),/LOCKED/);
 assert.throws(()=>createExecutiveBatch({mode:'local-rehearsal',owner,adapter,objectives:[...objectives,{objective:'bad',priority:9}]}),/INVALID_BATCH/);
 assert.equal(calls,0);
});
test('priority ordering and bounded overlapping planning produce separate reviews',async()=>{
 const f=fixture();const started=f.batch.start();assert.equal(started.activePlanning,2);assert.deepEqual(f.calls,['sum B','sum A']);
 f.finish('sum A',1);await flush();assert.deepEqual(f.calls,['sum B','sum A','sum C']);
 f.finish('sum B',2);f.finish('sum C',3);
 const r=await f.batch.waitForReviews();assert.ok(r.missions.every(m=>m.state==='awaiting_review'&&m.result===null&&m.reviewHash));assert.equal(r.activePlanning,0);assert.throws(()=>f.batch.start(),/ALREADY_STARTED/);
});
test('all selected jobs need exact individual approval before any dispatch',async()=>{
 const f=fixture(),[a,b,c]=await ready(f);
 assert.throws(()=>f.batch.approve(a.id,b.reviewHash),/MISMATCH/);
 f.batch.approve(a.id,a.reviewHash);
 await assert.rejects(f.batch.dispatchApproved([a.id,b.id]),/APPROVAL_REQUIRED/);assert.equal(f.batch.inspect(a.id).state,'queued');
 await assert.rejects(f.batch.dispatchApproved([a.id,a.id]),/INVALID_DISPATCH_SET/);
 const r=await f.batch.dispatchApproved([a.id]);assert.equal(r[0].state,'completed');assert.equal(r[0].result.tasks[0].receipt.output.sum,3);
 assert.equal(f.batch.inspect(c.id).state,'awaiting_review');await assert.rejects(f.batch.dispatchApproved([a.id]),/APPROVAL_REQUIRED/);
});
test('two execution lanes hold bounded active slots and verify all results',async()=>{
 const f=fixture(),missions=await ready(f);for(const m of missions)f.batch.approve(m.id,m.reviewHash);
 const running=f.batch.dispatchApproved(missions.map(m=>m.id));assert.equal(f.batch.snapshot().activeExecution,2);
 await assert.rejects(f.batch.dispatchApproved([missions[2].id]),/DISPATCH_BUSY/);
 const result=await running;assert.deepEqual(result.map(m=>m.result.tasks[0].receipt.output.sum),[3,2,4]);assert.ok(result.every(m=>m.state==='completed'));assert.equal(f.batch.snapshot().activeExecution,0);
});
test('cancel queued and running execution without affecting independent mission',async()=>{
 const f=fixture({maxExecution:1}),[a,b,c]=await ready(f);for(const m of [a,b,c])f.batch.approve(m.id,m.reviewHash);
 const running=f.batch.dispatchApproved([a.id,b.id,c.id]);assert.equal(f.batch.snapshot().activeExecution,1);
 f.batch.cancel(a.id);f.batch.cancel(b.id);
 const r=await running;assert.deepEqual(r.map(m=>m.state),['cancelled','cancelled','completed']);assert.equal(r[0].result,null);assert.equal(r[2].result.tasks[0].receipt.output.sum,4);
});
test('cancelled planning retains its slot until provider settles',async()=>{
 const f=fixture({maxPlanning:1});const [a]=f.batch.start().missions;f.batch.cancel(a.id);assert.equal(f.batch.snapshot().activePlanning,1);assert.deepEqual(f.calls,['sum B']);
 f.finish('sum B',2);await flush();f.finish('sum A',1);await flush();f.finish('sum C',3);
 const r=await f.batch.waitForReviews();assert.equal(r.missions[0].state,'cancelled');assert.equal(r.missions[0].reviewHash,null);assert.equal(r.missions[1].state,'awaiting_review');
});
test('failure and unsupported plans isolated; approved independent mission executes',async()=>{
 const f=fixture();f.batch.start();f.fail('sum B');f.raw('sum A',JSON.stringify({status:'unsupported',reason:'Not supported'}));await flush();f.finish('sum C',3);
 const [a,b,c]=(await f.batch.waitForReviews()).missions;assert.deepEqual([a.state,b.state,c.state],['failed','unsupported','awaiting_review']);
 f.batch.approve(c.id,c.reviewHash);assert.equal((await f.batch.dispatchApproved([c.id]))[0].state,'completed');
});
test('review expires and snapshots cannot change actual graph',async()=>{
 let time=100;const f=fixture({clock:()=>time});const [a,b]=await ready(f);a.graph.tasks[0].input.values=[999];f.batch.approve(a.id,a.reviewHash,100);f.batch.approve(b.id,b.reviewHash,10);time+=10;
 await assert.rejects(f.batch.dispatchApproved([a.id,b.id]),/APPROVAL_REQUIRED/);
 assert.equal(f.batch.inspect(b.id).state,'expired');assert.equal((await f.batch.dispatchApproved([a.id]))[0].result.tasks[0].receipt.output.sum,3);
});
test('multi-task plan preserves exact inputs and sequential dependency ordering',async()=>{
 const f=fixture({objectives:[{objective:'sum A',priority:1}]});f.batch.start();
 f.raw('sum A',JSON.stringify({status:'planned',tasks:[{id:'x',tool:'math.sum',input:{values:[1,2]}},{id:'y',tool:'text.stats',input:{text:'hello'}}]}));
 const [a]=(await f.batch.waitForReviews()).missions;assert.deepEqual(a.graph.tasks.map(t=>t.dependsOn),[[],['x']]);f.batch.approve(a.id,a.reviewHash);
 assert.deepEqual((await f.batch.dispatchApproved([a.id]))[0].result.tasks.map(t=>t.receipt.output),[{sum:3},{characters:5,words:1,lines:1}]);
});
