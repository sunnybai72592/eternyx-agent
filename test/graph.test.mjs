import test from 'node:test';
import assert from 'node:assert/strict';
import {createGraphSession,validateGraph} from '../src/graph.mjs';
import {executeMission,verifyLocalReceipt} from '../src/core.mjs';
const context={actor:'owner',tenant:'local',resource:'local-compute'};
const task=(id,dependsOn=[],values=[1,2])=>({id,tool:'math.sum',input:{values},dependsOn});
const graph=()=>({objective:'Calculate independent totals then final check',tasks:[task('a',[],[12,25,8]),task('b',[],[9,1]),task('c',['a','b'],[45,10])]});
const create=(g=graph(),opts={})=>createGraphSession(g,{context,...opts});
const approve=s=>s.approve(s.snapshot().reviewHash);
test('actual independent worker threads execute dependency graph and verify results',async()=>{
 const s=create();approve(s);const done=await s.execute();
 assert.equal(done.state,'completed');assert.equal(done.peakWorkers,2);
 assert.deepEqual(done.tasks.map(t=>t.receipt.output.sum),[45,10,55]);
 assert.equal(new Set(done.tasks.map(t=>t.threadId)).size,3);
 assert.ok(done.tasks.every(t=>t.threadId>0&&t.state==='verified'));
});
test('single worker limit',async()=>{const s=create(graph(),{maxParallel:1});approve(s);assert.equal((await s.execute()).peakWorkers,1);});
test('dependency ordering works with reverse input order',async()=>{
 const g=graph();g.tasks.reverse();const s=create(g);approve(s);assert.equal((await s.execute()).state,'completed');
});
test('unknown, duplicate and self dependencies denied',()=>{
 for(const dep of [['missing'],['b','b'],['a']]){const g=graph();g.tasks[0].dependsOn=dep;assert.throws(()=>validateGraph(g),/INVALID_DEPENDENCIES/);}
});
test('cycles denied before approval',()=>{const g=graph();g.tasks[0].dependsOn=['c'];assert.throws(()=>create(g),/DEPENDENCY_CYCLE/);});
test('external tools and malformed input denied',()=>{
 const g=graph();g.tasks[0].tool='shell.exec';assert.throws(()=>create(g),/TOOL_DENIED/);
 g.tasks[0]=task('a',[],['1']);assert.throws(()=>create(g),/INVALID_INPUT/);
});
test('review digest binds dependencies and snapshot edits cannot change graph',async()=>{
 const g=graph(),s=create(g);const p=s.snapshot();p.graph.tasks[0].input.values.push(999);g.tasks[2].dependsOn=[];
 const other=create(g);assert.throws(()=>s.approve(other.snapshot().reviewHash),/REVIEW_MISMATCH/);
 approve(s);assert.equal((await s.execute()).tasks[0].receipt.output.sum,45);
});
test('execution requires approval and cannot replay',async()=>{
 const s=create();await assert.rejects(s.execute(),/INVALID_GRAPH_STATE/);approve(s);await s.execute();await assert.rejects(s.execute(),/INVALID_GRAPH_STATE/);
});
test('expired grant prevents all worker starts',async()=>{
 let now=100;const s=create(graph(),{clock:()=>now});s.approve(s.snapshot().reviewHash,10);now=110;
 const r=await s.execute();assert.equal(r.state,'failed');assert.equal(r.peakWorkers,0);assert.ok(r.tasks.every(t=>t.error==='GRANT_EXPIRED'));
});
test('cancel before execution prevents workers',async()=>{const s=create();approve(s);s.cancel();await assert.rejects(s.execute(),/INVALID_GRAPH_STATE/);assert.equal(s.snapshot().peakWorkers,0);});
test('running cancellation terminates workers and skips descendants',async()=>{
 const s=create();approve(s);const p=s.execute();s.cancel();const r=await p;assert.equal(r.state,'cancelled');assert.equal(r.tasks[2].state,'skipped');assert.ok(r.tasks.every(t=>t.receipt===null));
});
test('worker deadline fails closed and never starts dependent task',async()=>{
 const s=create(graph(),{timeoutMs:1});approve(s);const r=await s.execute();assert.equal(r.state,'failed');assert.equal(r.tasks[2].state,'skipped');assert.ok(r.tasks.some(t=>t.error==='WORKER_TIMEOUT'));
});
test('parent receipt checker rejects tampering',()=>{
 const t=task('a');delete t.dependsOn;const r=executeMission({objective:'test',tasks:[t]}).receipts[0];assert.equal(verifyLocalReceipt(t,r),true);
 r.output.sum=900;assert.equal(verifyLocalReceipt(t,r),false);
});
test('invalid limits and resource denied',()=>{
 assert.throws(()=>create(graph(),{maxParallel:5}),/INVALID_WORKER_LIMIT/);assert.throws(()=>create(graph(),{timeoutMs:0}),/INVALID_WORKER_LIMIT/);
 assert.throws(()=>create(graph(),{context:{...context,resource:'production'}}),/INVALID_SCOPE/);
});
