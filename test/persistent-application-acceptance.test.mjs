import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPersistentApplicationAcceptance} from '../src/persistent-application-acceptance.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createPersistentApplicationAcceptance({mode:'local-rehearsal',scope,...opts});
const req=(eventId='change')=>({eventId,spec:{title:'Stock <demo>',items:[{id:'b',label:'Pipe',quantity:4},{id:'a',label:'Valve & seal',quantity:12}]},mutation:{id:'a',quantity:20}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('real SQLite application persists exact update through process restart and denies replay',async()=>{
 const app=make(),r=app.prepare(scope,req());
 await assert.rejects(app.execute(scope,{...approve(r),confirmation:'wrong'}),/APP_APPROVAL_REQUIRED/);
 const done=await app.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.deepEqual(done.result.checks.map(c=>[c.name,c.status]),[['unauthenticated-read',403],['initial-state',200],['unreviewed-update',403],['unauthenticated-update',403],['approved-update',200],['same-process-replay',409],['updated-state',200],['restart-state',200],['restart-replay',409],['database-file-denied',404],['rendered-updated-state',200],['independent-database-verification',200]]);
 assert.equal(app.verify(scope,r.id,done.result),true);
 assert.equal(done.result.checks[6].sha256,done.result.checks[7].sha256);
 const expected={rows:[{id:'a',label:'Valve & seal',quantity:20,revision:2},{id:'b',label:'Pipe',quantity:4,revision:1}],applied:[{event:'change',id:'a',quantity:20}]};
 assert.equal(done.result.checks.at(-1).sha256,createHash('sha256').update(JSON.stringify(expected)).digest('hex'));
 await assert.rejects(app.execute(scope,approve(r)),/APP_RUN_INACTIVE/);
});
test('default lock and malformed or arbitrary mutations rejected',()=>{
 assert.throws(()=>createPersistentApplicationAcceptance(),/LOCKED/);
 const app=make();
 for(const mutate of [q=>q.mutation.id='missing',q=>q.mutation.quantity=12,q=>q.mutation.quantity=-1,q=>q.spec.code='x',q=>q.spec.items.push(q.spec.items[0]),q=>q.mutation.sql='DROP TABLE items']){
  const q=req();mutate(q);assert.throws(()=>app.prepare(scope,q),/INVALID_PERSISTENT_APP/);
 }
 assert.equal(app.status(scope).retained,0);
});
test('review detached, scope denied, idempotent events and tampered receipt rejected',async()=>{
 const app=make(),q=req(),r=app.prepare(scope,q);q.mutation.quantity=99;r.manifest.plan.mutation.quantity=88;
 assert.throws(()=>app.prepare(scope,q),/APP_EVENT_CONFLICT/);
 assert.equal(app.prepare(scope,req()).id,r.id);
 await assert.rejects(app.execute({actor:'other',tenant:'local'},approve(r)),/APP_SCOPE_DENIED/);
 const done=await app.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.checks[0].status=200;assert.equal(app.verify(scope,r.id,fake),false);
});
test('running cancellation retains capacity until processes and temporary DB are cleaned',async()=>{
 const app=make(),r=app.prepare(scope,req()),s=app.prepare(scope,req('another'));
 const pending=app.execute(scope,approve(r));assert.equal(app.cancel(scope,r.id).state,'cancelling');
 await assert.rejects(app.execute(scope,approve(s)),/APP_BUSY/);
 const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);assert.equal(app.status(scope).active,false);
 assert.equal((await app.execute(scope,approve(s))).state,'completed');
});
test('review expiry and bounded retention',async()=>{
 let t=1;const app=make({clock:()=>t,maxRuns:2}),r=app.prepare(scope,req()),s=app.prepare(scope,req('another'));
 app.cancel(scope,r.id);await assert.rejects(app.execute(scope,approve(r)),/APP_RUN_INACTIVE/);
 t+=300000;await assert.rejects(app.execute(scope,approve(s)),/APP_RUN_INACTIVE/);
 assert.equal(app.inspect(scope,s.id).state,'expired');assert.throws(()=>app.prepare(scope,req('third')),/APP_CAPACITY/);
});
