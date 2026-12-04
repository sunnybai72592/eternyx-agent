import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCrudApplicationAcceptance} from '../src/persistent-application-acceptance.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createCrudApplicationAcceptance({mode:'local-rehearsal',scope,...opts});
const req=(eventId='cycle')=>({eventId,spec:{title:'Stock & tools',items:[{id:'old',label:'Pipe',quantity:3}]},operations:[{operation:'create',id:'new',label:'Valve <test>',quantity:5},{operation:'update',id:'new',label:'Valve & seal',quantity:8,expectedRevision:1},{operation:'delete',id:'old',expectedRevision:1}]});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('real CRUD lifecycle, restart, ordering, unauthorized writes and exact ledger',async()=>{
 const a=make(),r=a.prepare(scope,req());
 await assert.rejects(a.execute(scope,{...approve(r),confirmation:'wrong'}),/APP_APPROVAL_REQUIRED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const checks=Object.fromEntries(done.result.checks.map(c=>[c.name,c.status]));
 for(const name of ['apply-1','apply-2','apply-3','state-1','state-2','state-3','restart-state','final-rendered-state','independent-crud-ledger'])assert.equal(checks[name],200);
 for(const name of ['unauthenticated-read','unauthenticated-write','unreviewed-write'])assert.equal(checks[name],403);
 for(const name of ['out-of-order','same-process-replay','restart-replay'])assert.equal(checks[name],409);
 assert.equal(checks['legacy-write-denied'],404);assert.equal(checks['database-file-denied'],404);
 const expected={rows:[{id:'new',label:'Valve & seal',quantity:8,revision:2}],events:[{sequence:1,event:'cycle-1',operation:'create',id:'new'},{sequence:2,event:'cycle-2',operation:'update',id:'new'},{sequence:3,event:'cycle-3',operation:'delete',id:'old'}]};
 assert.equal(done.result.checks.at(-1).sha256,createHash('sha256').update(JSON.stringify(expected)).digest('hex'));
 assert.equal(a.verify(scope,r.id,done.result),true);assert.equal(a.status(scope).active,false);
 await assert.rejects(a.execute(scope,approve(r)),/APP_RUN_INACTIVE/);
});
test('default lock, invalid revisions, duplicate IDs, unbounded and arbitrary operations deny',()=>{
 assert.throws(()=>createCrudApplicationAcceptance(),/LOCKED/);
 const a=make();
 for(const mutate of [q=>q.operations[0].id='old',q=>q.operations[1].expectedRevision=2,q=>q.operations[2].id='missing',q=>q.operations[0].sql='DELETE',q=>q.operations[0].operation='shell',q=>q.operations[0].quantity=-1,q=>q.operations.push(...q.operations)]){
  const q=req();mutate(q);assert.throws(()=>a.prepare(scope,q),/INVALID_CRUD_APP/);
 }
 assert.equal(a.status(scope).retained,0);
});
test('empty inventory and one reviewed create are supported',async()=>{
 const a=make(),r=a.prepare(scope,{eventId:'one',spec:{title:'Empty',items:[]},operations:[{operation:'create',id:'x',label:'X',quantity:0}]});
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);assert.equal(a.verify(scope,r.id,done.result),true);
});
test('scope, detached manifest, replay conflict, receipt forgery and cancellation',async()=>{
 const a=make(),q=req(),r=a.prepare(scope,q);q.operations[0].quantity=99;r.manifest.plan.operations[0].quantity=88;
 assert.throws(()=>a.prepare(scope,q),/APP_EVENT_CONFLICT/);
 assert.equal(a.prepare(scope,req()).id,r.id);
 await assert.rejects(a.execute({actor:'other',tenant:'local'},approve(r)),/APP_SCOPE_DENIED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.checks[0].status=200;assert.equal(a.verify(scope,r.id,fake),false);
 const next=a.prepare(scope,req('next')),pending=a.execute(scope,approve(next));
 assert.equal(a.cancel(scope,next.id).state,'cancelling');
 assert.equal((await pending).state,'cancelled');assert.equal(a.status(scope).active,false);
});
