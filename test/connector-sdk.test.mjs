import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createConnectorRegistry} from '../src/connector-sdk.mjs';
const scope={actor:'owner',tenant:'tenant-a'};
const make=(opts={})=>createConnectorRegistry({mode:'offline-rehearsal',scope,...opts});
const seller=()=>({id:'seller',revision:'v1',scope,fields:['status','amountCents','privateNote'],operations:[{id:'order-summary',fields:['status','amountCents'],resourceIds:['order-a']}],records:[{id:'order-a',values:{status:'shipped',amountCents:2500,privateNote:'not permitted'}},{id:'order-b',values:{status:'pending',amountCents:900,privateNote:'not permitted'}}]});
const workspace=()=>({id:'workspace',revision:'v2',scope,fields:['title','state'],operations:[{id:'task-status',fields:['state'],resourceIds:['task-a']}],records:[{id:'task-a',values:{title:'private title',state:'done'}}]});
const req=(eventId='one')=>({eventId,connectorId:'seller',operationId:'order-summary',resourceId:'order-a'});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('default lock and scope binding deny unauthorized connectors',()=>{
 assert.throws(()=>createConnectorRegistry({scope}),/LOCKED/);
 const r=make();assert.throws(()=>r.register({...seller(),scope:{actor:'other',tenant:'tenant-a'}}),/SCOPE_DENIED/);
 assert.throws(()=>r.register({...seller(),scope:{actor:'owner',tenant:'tenant-b'}}),/SCOPE_DENIED/);
 assert.deepEqual(r.catalog(),[]);
});
test('two unrelated connector definitions operate without any change to the core',()=>{
 const r=make();r.register(seller());r.register(workspace());
 const a=r.prepare(req()),b=r.prepare({eventId:'two',connectorId:'workspace',operationId:'task-status',resourceId:'task-a'});
 assert.equal(a.result,null);assert.equal(b.result,null);
 const x=r.execute(approval(a)),y=r.execute(approval(b));
 assert.equal(x.state,'completed');assert.deepEqual(x.result.output,{resourceId:'order-a',values:{status:'shipped',amountCents:2500}});
 assert.deepEqual(y.result.output,{resourceId:'task-a',values:{state:'done'}});
 assert.equal(x.result.externalActions,false);assert.equal(x.result.networkUsed,false);
 assert.equal(r.verifyReceipt(x.id,x.result),true);assert.equal(r.verifyReceipt(y.id,y.result),true);
 assert.ok(!JSON.stringify(r.catalog()).includes('private title'));
});
test('unknown resources, operations, extra inputs and mutation requests fail closed',()=>{
 const r=make();r.register(seller());
 for(const patch of [{resourceId:'order-b'},{operationId:'refund'},{operationId:'constructor'},{connectorId:'missing'},{fields:['privateNote']}]){
  assert.throws(()=>r.prepare({...req(),...patch}),/CONNECTOR_/);
 }
});
test('exact approval, replay conflict and one-use execution',()=>{
 const r=make();r.register(seller());r.register(workspace());
 const a=r.prepare(req());
 assert.deepEqual(r.prepare(req()),a);
 assert.throws(()=>r.prepare({eventId:'one',connectorId:'workspace',operationId:'task-status',resourceId:'task-a'}),/EVENT_CONFLICT/);
 assert.throws(()=>r.execute({...approval(a),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 assert.equal(r.execute(approval(a)).state,'completed');
 assert.throws(()=>r.execute(approval(a)),/RUN_INACTIVE/);
 assert.equal(r.prepare(req()).state,'completed');
});
test('revocation affects outstanding grants, not unrelated connector or historical verification',()=>{
 const r=make();r.register(seller());r.register(workspace());
 const a=r.prepare(req()),completed=r.execute(approval(a)),b=r.prepare(req('two'));
 r.revoke('seller');
 assert.equal(r.inspect(b.id).state,'revoked');
 assert.throws(()=>r.execute(approval(b)),/INACTIVE/);
 assert.throws(()=>r.prepare(req('three')),/UNAVAILABLE/);
 assert.throws(()=>r.register(seller()),/ALREADY_REGISTERED/);
 assert.equal(r.verifyReceipt(a.id,completed.result),true);
 const w=r.prepare({eventId:'four',connectorId:'workspace',operationId:'task-status',resourceId:'task-a'});
 assert.equal(r.execute(approval(w)).state,'completed');
});
test('expiry, cancellation, capacity and backward clock deny',()=>{
 let t=1000;const r=make({clock:()=>t,maxRuns:2});r.register(seller());
 const a=r.prepare(req()),b=r.prepare(req('two'));r.cancel(a.id);
 assert.throws(()=>r.execute(approval(a)),/INACTIVE/);
 t+=300000;assert.throws(()=>r.execute(approval(b)),/INACTIVE/);
 assert.equal(r.inspect(b.id).state,'expired');assert.throws(()=>r.prepare(req('three')),/CAPACITY/);
 t--;assert.throws(()=>r.inspect(b.id),/INVALID_CLOCK/);
});
test('immutable registered snapshots and detached review/receipt objects',()=>{
 const r=make(),d=seller();r.register(d);d.records[0].values.amountCents=999;
 const a=r.prepare(req());a.manifest.resourceId='order-b';
 const done=r.execute(approval(a));assert.equal(done.result.output.values.amountCents,2500);
 done.result.output.values.amountCents=999;
 assert.equal(r.verifyReceipt(done.id,done.result),false);
 const {resultHash,...body}=done.result;
 done.result.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(r.verifyReceipt(done.id,done.result),false);
 assert.equal(r.verifyReceipt(done.id,r.inspect(done.id).result),true);
});
test('reject executable or malformed definitions, undeclared fields and resource aliases',()=>{
 const r=make();
 for(const mutate of [d=>d.run=()=>1,d=>d.fields.push('constructor'),d=>d.operations[0].fields.push('unknown'),d=>d.operations[0].resourceIds.push('missing'),d=>d.records.push(d.records[0]),d=>d.records[0].values.amountCents=NaN,d=>d.records[0].values.privateNote='x'.repeat(513)]){
  const d=seller();mutate(d);assert.throws(()=>r.register(d),/CONNECTOR_/);
 }
 assert.deepEqual(r.catalog(),[]);
});
