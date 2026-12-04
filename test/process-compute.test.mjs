import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createProcessCompute} from '../src/process-compute.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createProcessCompute({mode:'local-rehearsal',scope,...opts});
const request=(eventId='one')=>({eventId,task:{id:'sum',tool:'math.sum',input:{values:[12,25,8]}}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('default lock and arbitrary commands rejected before admission',()=>{
 assert.throws(()=>createProcessCompute(),/LOCKED/);
 const p=make();
 for(const task of [{id:'x',tool:'shell.exec',input:{command:'echo nope'}},{...request().task,command:'echo nope'},{id:'x',tool:'math.sum',input:{values:[1],cwd:'/tmp'}}])assert.throws(()=>p.prepare(scope,{eventId:'bad',task}),/TOOL_DENIED|INVALID_TASK|INVALID_INPUT/);
 assert.equal(p.status(scope).retained,0);
});
test('real subprocess runs fixed task with independent parent receipt verification',async()=>{
 const p=make(),r=p.prepare(scope,request());
 assert.equal(r.result,null);assert.equal(p.status(scope).active,false);
 await assert.rejects(p.execute(scope,{...approve(r),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=await p.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.receipt.output.sum,45);assert.equal(p.verify(scope,r.id,done.result),true);
 assert.equal(p.status(scope).active,false);
 const fake=structuredClone(done.result);fake.receipt.output.sum=46;
 fake.receipt.outputHash=createHash('sha256').update(JSON.stringify(fake.receipt.output)).digest('hex');
 const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(p.verify(scope,r.id,fake),false);
 await assert.rejects(p.execute(scope,approve(r)),/RUN_INACTIVE/);
});
test('text input is data even when it resembles a shell command',async()=>{
 const p=make(),r=p.prepare(scope,{eventId:'text',task:{id:'text',tool:'text.stats',input:{text:'echo hello; $(whoami)'}}});
 const done=await p.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.receipt.output.words,3);
});
test('scope, event replay and detached manifests',async()=>{
 const p=make(),q=request(),r=p.prepare(scope,q);
 const other={actor:'other',tenant:'local'};
 assert.throws(()=>p.inspect(other,r.id),/SCOPE_DENIED/);
 assert.throws(()=>p.cancel(other,r.id),/SCOPE_DENIED/);
 await assert.rejects(p.execute(other,approve(r)),/SCOPE_DENIED/);
 q.task.input.values[0]=999;r.manifest.task.input.values[0]=888;
 assert.throws(()=>p.prepare(scope,q),/EVENT_CONFLICT/);
 assert.equal(p.prepare(scope,request()).id,r.id);
 const done=await p.execute(scope,approve(r));assert.equal(done.result.receipt.output.sum,45);
});
test('running cancellation retains single slot until child exit and cleanup',async()=>{
 const p=make(),a=p.prepare(scope,request()),b=p.prepare(scope,request('two'));
 const run=p.execute(scope,approve(a));assert.equal(p.status(scope).active,true);
 assert.equal(p.cancel(scope,a.id).state,'cancelling');
 await assert.rejects(p.execute(scope,approve(b)),/PROCESS_BUSY/);
 const cancelled=await run;assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.result,null);
 assert.equal(p.status(scope).active,false);
 assert.equal((await p.execute(scope,approve(b))).state,'completed');
});
test('deadline kills fixed child and discards output',async()=>{
 const p=make({timeoutMs:1}),r=p.prepare(scope,request());
 const done=await p.execute(scope,approve(r));assert.equal(done.state,'failed');assert.equal(done.error,'PROCESS_TIMEOUT');
 assert.equal(done.result,null);assert.equal(p.status(scope).active,false);
});
test('expiry, pre-execution cancellation and retained event capacity',async()=>{
 let t=1000;const p=make({clock:()=>t,maxRuns:2}),a=p.prepare(scope,request()),b=p.prepare(scope,request('two'));
 assert.equal(p.cancel(scope,a.id).state,'cancelled');
 await assert.rejects(p.execute(scope,approve(a)),/RUN_INACTIVE/);
 t+=300000;await assert.rejects(p.execute(scope,approve(b)),/RUN_INACTIVE/);
 assert.equal(p.inspect(scope,b.id).state,'expired');
 assert.throws(()=>p.prepare(scope,request('three')),/CAPACITY/);
});
