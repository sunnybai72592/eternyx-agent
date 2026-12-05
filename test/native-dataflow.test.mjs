import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createNativeDataflow,verifyDataflowResult} from '../src/native-dataflow.mjs';
const scope={actor:'owner',tenant:'local'};
const make=(opts={})=>createNativeDataflow({mode:'local-rehearsal',scope,...opts});
const literal=(id,tool,input)=>({id,kind:'literal',tool,input});
const derived=(id,tool,refs)=>({id,kind:'derived',tool,refs});
const ref=(taskId,field)=>({taskId,field});
const plan=()=>({objective:'Calculate verified totals across sources',tasks:[
 derived('final','math.summary',[ref('combined','sum'),ref('words','words')]),
 literal('first','math.sum',{values:[12,25,8]}),
 literal('words','text.stats',{text:'alpha beta gamma'}),
 literal('second','math.sum',{values:[5,10]}),
 derived('combined','math.sum',[ref('first','sum'),ref('second','sum')])
]});
const req=(eventId='one',p=plan())=>({eventId,plan:p});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('real worker waves pass verified outputs through a three-level dataflow',async()=>{
 const h=make(),r=h.prepare(scope,req());assert.equal(r.result,null);
 await assert.rejects(h.execute(scope,{...approval(r),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=await h.execute(scope,approval(r));assert.equal(done.state,'completed',done.error);
 assert.deepEqual(done.result.tasks.map(t=>t.id),['first','words','second','combined','final']);
 assert.deepEqual(done.result.tasks[3].task.input.values,[45,15]);
 assert.deepEqual(done.result.tasks[4].task.input.values,[60,3]);
 assert.deepEqual(done.result.tasks[4].receipt.output,{count:2,sum:63,min:3,max:60});
 assert.equal(h.verify(scope,r.id,done.result),true);assert.equal(verifyDataflowResult(r.manifest,done.result,scope),true);
 await assert.rejects(h.execute(scope,approval(r)),/RUN_INACTIVE/);assert.deepEqual(h.prepare(scope,req()),done);h.close();
});
test('cycles, missing references, unsupported fields and arbitrary tools denied at review',()=>{
 const h=make();
 for(const tasks of [
 [derived('a','math.sum',[ref('b','sum')]),derived('b','math.sum',[ref('a','sum')])],
 [derived('a','math.sum',[ref('missing','sum')])],
 [literal('a','math.sum',{values:[1]}),derived('b','math.sum',[ref('a','constructor')])],
 [literal('a','math.sum',{values:[1]}),derived('b','shell.exec',[ref('a','sum')])],
 [literal('a','shell.exec',{command:'echo no'})]
 ])assert.throws(()=>h.prepare(scope,req('bad',{objective:'bad',tasks})),/DATAFLOW_|TOOL_DENIED/);
 assert.equal(h.status(scope).retained,0);h.close();
});
test('derived numeric bound fails closed without exposing partial results',async()=>{
 const h=make(),r=h.prepare(scope,req('overflow',{objective:'Bound downstream input',tasks:[literal('large','math.sum',{values:[1e9,1e9]}),derived('next','math.sum',[ref('large','sum')])]}));
 const done=await h.execute(scope,approval(r));assert.equal(done.state,'failed');assert.equal(done.error,'DATAFLOW_DERIVED_LIMIT');assert.equal(done.result,null);h.close();
});
test('verification rejects forged downstream inputs even with valid task receipts and rehashed result',async()=>{
 const h=make(),r=h.prepare(scope,req()),done=await h.execute(scope,approval(r));assert.equal(done.state,'completed');
 const fake=structuredClone(done.result),d=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const last=fake.tasks.at(-1);last.task.input.values=[60,4];last.receipt.inputHash=d(last.task.input);last.receipt.output={count:2,sum:64,min:4,max:60};last.receipt.outputHash=d(last.receipt.output);
 const {resultHash,...body}=fake;fake.resultHash=d(body);
 assert.equal(verifyDataflowResult(r.manifest,fake,scope),false);h.close();
});
test('running cancellation drains workers and blocks another dispatch until cleanup',async()=>{
 const h=make(),a=h.prepare(scope,req('one')),b=h.prepare(scope,req('two'));
 const pending=h.execute(scope,approval(a));assert.equal(h.status(scope).active,true);h.cancel(scope,a.id);
 await assert.rejects(h.execute(scope,approval(b)),/BUSY/);
 const stopped=await pending;assert.equal(stopped.state,'cancelled');assert.equal(stopped.result,null);
 assert.equal((await h.execute(scope,approval(b))).state,'completed');h.close();
});
test('scope, detached review, capacity, expiry and event conflicts',async()=>{
 let t=100;const h=make({clock:()=>t,maxRuns:2}),input=req(),a=h.prepare(scope,input);
 input.plan.tasks[1].input.values[0]=1000;a.manifest.plan.tasks[1].input.values[0]=2000;
 assert.throws(()=>h.prepare(scope,input),/EVENT_CONFLICT/);
 assert.equal(h.prepare(scope,req()).manifest.plan.tasks[1].input.values[0],12);
 assert.throws(()=>h.inspect({actor:'other',tenant:'local'},a.id),/SCOPE_DENIED/);
 const b=h.prepare(scope,req('two'));assert.throws(()=>h.prepare(scope,req('three')),/CAPACITY/);
 h.cancel(scope,a.id);t+=300000;await assert.rejects(h.execute(scope,approval(b)),/RUN_INACTIVE/);assert.equal(h.inspect(scope,b.id).state,'expired');h.close();
});
test('worker timeout denies completed result; runtime defaults locked',async()=>{
 assert.throws(()=>createNativeDataflow(),/LOCKED/);
 const h=make({timeoutMs:1}),r=h.prepare(scope,req()),done=await h.execute(scope,approval(r));assert.equal(done.state,'failed');assert.equal(done.result,null);h.close();
});
