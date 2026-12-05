import test from 'node:test';
import assert from 'node:assert/strict';
import {compileRelationalApplication,createRelationalApplicationRuntime} from '../src/relational-application-runtime.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(options={})=>createRelationalApplicationRuntime({mode:'local-rehearsal',scope,...options});
const req=(eventId='cycle')=>({eventId,schema:{title:'Projects <demo>',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]},{name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'progress',type:'integer',min:0,max:100},{name:'active',type:'boolean'}]}]},records:[{entity:'projects',id:'p1',values:{title:'First'}},{entity:'projects',id:'p2',values:{title:'Archive'}},{entity:'tasks',id:'t1',values:{project:'p1',progress:25,active:true}}],operations:[{operation:'create',entity:'tasks',id:'t2',values:{project:'p2',progress:10,active:true}},{operation:'update',entity:'tasks',id:'t2',values:{project:'p1',progress:100,active:false}},{operation:'delete',entity:'projects',id:'p2'},{operation:'delete',entity:'tasks',id:'t2'}]});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('generated relational HTTP routes, ordered CRUD, reopened database and final evidence',async()=>{
 const a=make(),r=a.prepare(scope,req());
 assert.equal(r.result,null);assert.equal(r.manifest.plan.snapshots.length,4);
 await assert.rejects(a.execute(scope,{...approve(r),confirmation:'yes'}),/RELATIONAL_APPROVAL_REQUIRED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.operations,4);assert.equal(done.result.records,2);assert.equal(done.result.foreignKeyViolations,0);
 const c=Object.fromEntries(done.result.checks.map(x=>[x.name,x.status]));
 for(const key of ['initial-projects','initial-tasks','reopened-tasks','apply-1','apply-2','apply-3','apply-4','generated-html'])assert.equal(c[key],200);
 for(const key of ['unauthenticated-read','unauthenticated-write','unreviewed-write'])assert.equal(c[key],403);
 assert.equal(c['out-of-order'],409);assert.equal(c['restart-replay'],409);assert.equal(c['database-file-denied'],404);
 assert.equal(a.verify(scope,r.id,done.result),true);
 await assert.rejects(a.execute(scope,approve(r)),/RELATIONAL_RUN_INACTIVE/);
});
test('invalid relational mutations and arbitrary instructions deny before execution',()=>{
 for(const mutate of [q=>q.operations[0].values.project='missing',q=>q.operations[0].values.progress=101,q=>q.operations[0].values.active=1,q=>q.operations[0].id='t1',q=>q.operations[0].sql='DROP TABLE x',q=>q.operations[0].entity='unknown',q=>q.operations[0]={operation:'delete',entity:'projects',id:'p1'},q=>q.operations[0]={operation:'delete',entity:'tasks',id:'t1'}]){
  const q=req();mutate(q);assert.throws(()=>compileRelationalApplication(q),/INVALID_SCHEMA_SPEC|INVALID_RELATIONAL_APP/);
 }
});
test('review scope, detached plans, replay conflict and altered receipts',async()=>{
 const a=make(),q=req(),r=a.prepare(scope,q);
 q.operations[0].values.progress=12;r.manifest.plan.operations[0].values.progress=13;
 assert.throws(()=>a.prepare(scope,q),/RELATIONAL_EVENT_CONFLICT/);
 assert.equal(a.prepare(scope,req()).id,r.id);
 await assert.rejects(a.execute({actor:'other',tenant:'local'},approve(r)),/RELATIONAL_SCOPE_DENIED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.operations=5;assert.equal(a.verify(scope,r.id,fake),false);
});
test('default lock, cancellation and active capacity',async()=>{
 assert.throws(()=>createRelationalApplicationRuntime(),/RELATIONAL_RUNTIME_LOCKED/);
 const a=make(),r=a.prepare(scope,req()),s=a.prepare(scope,req('second'));
 const pending=a.execute(scope,approve(r));
 assert.equal(a.cancel(scope,r.id).state,'cancelling');
 await assert.rejects(a.execute(scope,approve(s)),/RELATIONAL_BUSY/);
 const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);assert.equal(a.status(scope).active,false);
 assert.equal((await a.execute(scope,approve(s))).state,'completed');
});
