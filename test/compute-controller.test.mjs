import test from 'node:test';import assert from 'node:assert/strict';import {createComputeController} from '../src/compute-controller.mjs';
const a={actor:'a',tenant:'test'},b={actor:'b',tenant:'test'},other={actor:'a',tenant:'other'};
const graph={objective:'Synthetic sum and text',tasks:[{id:'sum',tool:'math.sum',input:{values:[12,25,8]},dependsOn:[]},{id:'text',tool:'text.stats',input:{text:'red blue green'},dependsOn:['sum']}]};
const make=opts=>createComputeController({mode:'local-rehearsal',...opts});
function queued(c,owner=a){const j=c.submit(owner,graph);c.approve(owner,j.id,j.reviewHash);return j;}
test('cloud execution is locked by default and rejects remote mode',()=>{const c=createComputeController();assert.throws(()=>c.submit(a,graph),/LOCKED/);assert.throws(()=>createComputeController({mode:'cloud'}),/INVALID/);});
test('explicit exact review required before one-time dispatch',async()=>{
 const c=make(),j=c.submit(a,graph);assert.throws(()=>c.approve(a,j.id,'wrong'),/MISMATCH/);
 await assert.rejects(c.dispatch(a,j.id),/INVALID_JOB_STATE/);c.approve(a,j.id,j.reviewHash);
 const r=await c.dispatch(a,j.id);assert.equal(r.state,'completed');assert.deepEqual(r.result.tasks.map(t=>t.receipt.output),[{sum:45},{characters:14,words:3,lines:1}]);assert.equal(r.result.peakWorkers,1);
 await assert.rejects(c.dispatch(a,j.id),/INVALID_JOB_STATE/);assert.equal(c.capacity().active,0);
});
test('owner and tenant labels isolate review, dispatch, cancellation and listing',async()=>{
 const c=make(),j=c.submit(a,graph);
 for(const owner of [b,other]){assert.throws(()=>c.status(owner,j.id),/DENIED/);assert.throws(()=>c.approve(owner,j.id,j.reviewHash),/DENIED/);await assert.rejects(c.dispatch(owner,j.id),/DENIED/);assert.throws(()=>c.cancel(owner,j.id),/DENIED/);assert.throws(()=>c.remove(owner,j.id),/DENIED/);assert.deepEqual(c.list(owner),[]);}
 assert.equal(c.list(a).length,1);
});
test('manifest copied and forbidden tools or dependency cycles rejected',async()=>{
 const c=make(),g=structuredClone(graph);const j=c.submit(a,g);g.tasks[0].input.values=[999];j.graph.tasks[0].input.values=[888];
 c.approve(a,j.id,j.reviewHash);assert.equal((await c.dispatch(a,j.id)).result.tasks[0].receipt.output.sum,45);
 const bad=structuredClone(graph);bad.tasks[0].tool='shell.exec';assert.throws(()=>c.submit(a,bad),/TOOL_DENIED/);
 const cycle=structuredClone(graph);cycle.tasks[0].dependsOn=['text'];assert.throws(()=>c.submit(a,cycle),/CYCLE/);
});
test('queue capacity is bounded until explicit terminal removal',()=>{
 const c=make({maxJobs:1}),j=c.submit(a,graph);assert.throws(()=>c.submit(b,graph),/CAPACITY/);assert.throws(()=>c.remove(a,j.id),/REAPABLE/);
 assert.equal(c.cancel(a,j.id).state,'cancelled');assert.equal(c.remove(a,j.id),true);assert.equal(c.capacity().retained,0);assert.equal(c.submit(b,graph).state,'awaiting_review');
});
test('review and queued authorization expiry deny execution',async()=>{
 let t=1000;const c=make({clock:()=>t});const j=c.submit(a,graph);t+=300000;assert.equal(c.status(a,j.id).state,'expired');
 const k=c.submit(a,graph);c.approve(a,k.id,k.reviewHash,10);t+=10;assert.equal(c.status(a,k.id).state,'expired');await assert.rejects(c.dispatch(a,k.id),/INVALID_JOB_STATE/);
});
test('active slot and duplicate claim stay locked until worker cleanup',async()=>{
 const c=make({maxActive:1}),j=queued(c),k=queued(c,b);
 const first=c.dispatch(a,j.id);assert.equal(c.capacity().active,1);
 await assert.rejects(c.dispatch(a,j.id),/INVALID_JOB_STATE/);await assert.rejects(c.dispatch(b,k.id),/COMPUTE_BUSY/);
 assert.equal(c.cancel(a,j.id).state,'cancelled');assert.throws(()=>c.remove(a,j.id),/REAPABLE/);
 assert.equal((await first).state,'cancelled');assert.equal(c.capacity().active,0);assert.equal((await c.dispatch(b,k.id)).state,'completed');
});
test('oversized manifest denied before allocating a job',()=>{
 const c=make(),g={objective:'large',tasks:Array.from({length:8},(_,i)=>({id:'t'+i,tool:'text.stats',input:{text:'a'.repeat(10000)},dependsOn:[]}))};
 assert.throws(()=>c.submit(a,g),/TOO_LARGE/);assert.equal(c.capacity().retained,0);
});
test('clock rollback invalidates review',()=>{let t=1000;const c=make({clock:()=>t});const j=c.submit(a,graph);t--;assert.equal(c.status(a,j.id).state,'expired');});
