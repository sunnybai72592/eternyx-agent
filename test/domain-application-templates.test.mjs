import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCrudApplicationAcceptance} from '../src/persistent-application-acceptance.mjs';
const scope={actor:'operator',tenant:'local'};
const create=()=>createCrudApplicationAcceptance({mode:'local-rehearsal',scope});
const req=(template,quantity=8)=>({eventId:'cycle',spec:{template,title:'Synthetic <demo>',items:[{id:'old',label:'Old',quantity:0}]},operations:[{operation:'create',id:'new',label:'New',quantity},{operation:'delete',id:'old',expectedRevision:1}]});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
for(const [kind,quantity,expected] of [
 ['inventory',8,{template:'inventory',records:1,totalQuantity:8,outOfStock:0}],
 ['task-progress',100,{template:'task-progress',records:1,completed:1,averageBasisPoints:10000}],
 ['service-capacity',1000,{template:'service-capacity',records:1,totalSlots:1000,unavailable:0}]
]){
 test('real '+kind+' application verifies domain summary after restart',async()=>{
  const a=create(),r=a.prepare(scope,req(kind,quantity));
  assert.equal(r.manifest.plan.spec.template,kind);
  const done=await a.execute(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
  assert.equal(done.state,'completed',done.error);
  assert.equal(done.result.checks.find(c=>c.name==='domain-summary').sha256,hash(expected));
  assert.equal(done.result.checks.at(-1).name,'independent-crud-ledger');
  assert.equal(a.verify(scope,r.id,done.result),true);
 });
}
test('unknown templates, inherited names and domain limits deny before review',()=>{
 const a=create();
 for(const [kind,quantity] of [['unknown',1],['constructor',1],['__proto__',1],['task-progress',101],['service-capacity',1001],['inventory',1000001]]){
  assert.throws(()=>a.prepare(scope,req(kind,quantity)),/INVALID_CRUD_APP/);
 }
 const q=req('task-progress');q.spec.items[0].quantity=101;
 assert.throws(()=>a.prepare(scope,q),/INVALID_CRUD_APP/);
 const update=req('task-progress');update.operations.push({operation:'update',id:'new',label:'New',quantity:101,expectedRevision:1});
 assert.throws(()=>a.prepare(scope,update),/INVALID_CRUD_APP/);
 assert.equal(a.status(scope).retained,0);
});
test('template is part of exact reviewed event and cannot be changed by the caller',()=>{
 const a=create(),q=req('inventory'),r=a.prepare(scope,q);
 q.spec.template='task-progress';assert.throws(()=>a.prepare(scope,q),/APP_EVENT_CONFLICT/);
 r.manifest.plan.spec.template='task-progress';
 assert.equal(a.inspect(scope,r.id).manifest.plan.spec.template,'inventory');
});
