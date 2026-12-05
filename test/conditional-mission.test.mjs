import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createConditionalMission,verifyConditionalResult} from '../src/conditional-mission.mjs';
const scope={actor:'owner',tenant:'local'};
const make=(opts={})=>createConditionalMission({mode:'local-rehearsal',scope,...opts});
const ref=(taskId,field='sum')=>({taskId,field});
const guard=(taskId,op,value,field='sum')=>({ref:ref(taskId,field),op,value});
const lit=(id,values,when=null)=>({id,kind:'literal',tool:'math.sum',input:{values},when});
const derived=(id,refs,when=null)=>({id,kind:'derived',tool:'math.sum',refs,when});
const join=(id,refs)=>({id,kind:'exclusive-join',tool:'math.sum',refs,when:null});
const plan=(n=45)=>({objective:'Select the approved numeric branch',tasks:[
 join('final',[ref('high'),ref('low')]),lit('source',[n]),
 derived('high',[ref('source')],guard('source','gte',40)),
 lit('low',[7],guard('source','lt',40)),
 derived('downstream',[ref('low')]),lit('guarded',[2],guard('low','gt',0))
]});
const req=(eventId='one',p=plan())=>({eventId,plan:p});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const find=(r,id)=>r.result.tasks.find(t=>t.id===id);
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('verified true branch executes, false branch and skipped dependencies have explicit evidence',async()=>{
 const h=make(),p=h.prepare(scope,req()),done=await h.execute(scope,approve(p));assert.equal(done.state,'completed',done.error);
 assert.equal(find(done,'high').receipt.output.sum,45);assert.equal(find(done,'high').guard.passed,true);
 assert.equal(find(done,'low').reason,'guard-false');assert.equal(find(done,'low').receipt,null);
 assert.equal(find(done,'downstream').reason,'dependency-skipped');assert.equal(find(done,'guarded').reason,'guard-source-skipped');
 assert.deepEqual(find(done,'final').selectedRefs,[ref('high')]);assert.equal(find(done,'final').receipt.output.sum,45);
 assert.equal(done.result.verifiedCount,3);assert.equal(done.result.skippedCount,3);
 assert.equal(h.verify(scope,p.id,done.result),true);h.close();
});
test('alternate branch and exclusive join select the other verified output',async()=>{
 const h=make(),p=h.prepare(scope,req('two',plan(39))),done=await h.execute(scope,approve(p));assert.equal(done.state,'completed',done.error);
 assert.equal(find(done,'high').state,'skipped');assert.deepEqual(find(done,'final').selectedRefs,[ref('low')]);
 assert.equal(find(done,'final').receipt.output.sum,7);assert.equal(find(done,'downstream').receipt.output.sum,7);
 assert.equal(verifyConditionalResult(p.manifest,done.result,scope),true);h.close();
});
test('six predicates are evaluated on real verified integer output including equality boundaries',async()=>{
 const h=make(),ops=['eq','ne','lt','lte','gt','gte'],p=h.prepare(scope,req('predicates',{objective:'Check predicates',tasks:[lit('source',[10]),...ops.map(op=>lit(op,[1],guard('source',op,10)))]}));
 const done=await h.execute(scope,approve(p));assert.equal(done.state,'completed');
 assert.deepEqual(ops.map(op=>find(done,op).guard.passed),[true,false,false,true,false,true]);h.close();
});
test('exclusive join fails closed on zero or multiple verified alternatives',async()=>{
 const h=make();
 for(const [id,value] of [['none',0],['both',1]]){
  const tasks=[lit('source',[value]),lit('a',[1],guard('source','eq',1)),lit('b',[2],guard('source','eq',1)),join('final',[ref('a'),ref('b')])];
  const p=h.prepare(scope,req(id,{objective:'Join cardinality',tasks})),d=await h.execute(scope,approve(p));
  assert.equal(d.state,'failed');assert.equal(d.error,'BRANCH_JOIN_CARDINALITY');assert.equal(d.result,null);
 }h.close();
});
test('cycle, missing or forbidden reference, arbitrary predicate and duplicate join source denied',()=>{
 const h=make();
 for(const tasks of [
 [lit('a',[1],guard('b','eq',1)),lit('b',[1],guard('a','eq',1))],
 [lit('a',[1],guard('missing','eq',1))],
 [lit('a',[1]),lit('b',[2],guard('a','eq',1,'constructor'))],
 [lit('a',[1]),lit('b',[2],guard('a','eval',1))],
 [lit('a',[1]),join('b',[ref('a'),ref('a')])],
 [{id:'a',kind:'literal',tool:'shell.exec',input:{},when:null}]
 ])assert.throws(()=>h.prepare(scope,req('bad',{objective:'Bad plan',tasks})),/BRANCH_|TOOL_DENIED/);
 assert.equal(h.status(scope).retained,0);h.close();
});
test('rehashing a forged predicate or skip reason cannot establish valid evidence',async()=>{
 const h=make(),p=h.prepare(scope,req()),done=await h.execute(scope,approve(p));assert.equal(done.state,'completed');
 for(const mutate of [r=>r.tasks.find(t=>t.id==='low').guard.actual=39,r=>r.tasks.find(t=>t.id==='downstream').reason='guard-false',r=>r.tasks.find(t=>t.id==='final').selectedRefs=[ref('low')]]){
  const fake=structuredClone(done.result);mutate(fake);const {resultHash,...body}=fake;fake.resultHash=digest(body);
  assert.equal(verifyConditionalResult(p.manifest,fake,scope),false);
 }h.close();
});
test('derived output limits and worker failures yield no partial report',async()=>{
 const h=make(),p=h.prepare(scope,req('limit',{objective:'Bound derived values',tasks:[lit('large',[1e9,1e9]),derived('next',[ref('large')])]})),d=await h.execute(scope,approve(p));
 assert.equal(d.state,'failed');assert.equal(d.error,'BRANCH_DERIVED_LIMIT');assert.equal(d.result,null);h.close();
 const slow=make({timeoutMs:1}),q=slow.prepare(scope,req()),failed=await slow.execute(scope,approve(q));assert.equal(failed.state,'failed');assert.equal(failed.result,null);slow.close();
});
test('exact one-use approval, detached plans, event conflicts and scope denial',async()=>{
 const h=make(),input=req(),p=h.prepare(scope,input);input.plan.tasks[1].input.values[0]=0;
 assert.throws(()=>h.prepare(scope,input),/EVENT_CONFLICT/);
 await assert.rejects(h.execute(scope,{...approve(p),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 assert.throws(()=>h.inspect({actor:'other',tenant:'local'},p.id),/SCOPE_DENIED/);
 const done=await h.execute(scope,approve(p));assert.equal(done.state,'completed');assert.deepEqual(h.prepare(scope,req()),done);
 await assert.rejects(h.execute(scope,approve(p)),/RUN_INACTIVE/);h.close();
});
test('running cancellation drains worker graph and blocks another dispatch until cleanup',async()=>{
 const h=make(),a=h.prepare(scope,req()),b=h.prepare(scope,req('two')),pending=h.execute(scope,approve(a));
 assert.equal(h.status(scope).active,true);h.cancel(scope,a.id);await assert.rejects(h.execute(scope,approve(b)),/BUSY/);
 const stopped=await pending;assert.equal(stopped.state,'cancelled');assert.equal(stopped.result,null);
 assert.equal((await h.execute(scope,approve(b))).state,'completed');h.close();
});
test('default lock, capacity and exact deadline expiry',async()=>{
 assert.throws(()=>createConditionalMission(),/LOCKED/);
 let time=100;const h=make({clock:()=>time,maxRuns:2}),a=h.prepare(scope,req()),b=h.prepare(scope,req('two'));
 assert.throws(()=>h.prepare(scope,req('three')),/CAPACITY/);h.cancel(scope,a.id);time+=300000;
 assert.equal(h.inspect(scope,b.id).state,'expired');await assert.rejects(h.execute(scope,approve(b)),/RUN_INACTIVE/);h.close();
});
