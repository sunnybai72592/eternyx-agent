import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalConnectorHost} from '../src/connector-sdk.mjs';
import {createInventoryConnector} from '../src/inventory-connector.mjs';
const scope={actor:'owner',tenant:'local'};
const inventory=()=>createInventoryConnector({scope,items:[{sku:'A1',quantity:7}]});
const host=(options={})=>createLocalConnectorHost({mode:'local-rehearsal',scope,connectors:[inventory()],...options});
const request=(eventId='event',sku='A1')=>({eventId,connectorId:'inventory-lookup',input:{sku}});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('independent connector lookup, exact approval, receipt and idempotent replay',()=>{
 const h=host(),r=h.prepare(request());assert.equal(r.state,'awaiting_review');
 assert.throws(()=>h.execute({...approval(r),confirmation:'APPROVE'}),/CONNECTOR_APPROVAL_REQUIRED/);
 const result=h.execute(approval(r));assert.equal(result.state,'completed');assert.deepEqual(result.result.output,{sku:'A1',found:true,quantity:7});assert.match(result.result.resultHash,/^[a-f0-9]{64}$/);
 assert.deepEqual(h.prepare(request()),result);assert.throws(()=>h.execute(approval(r)),/CONNECTOR_RUN_INACTIVE/);
 assert.throws(()=>h.prepare(request('event','B')),/CONNECTOR_EVENT_CONFLICT/);
 const b=h.prepare(request('second','B'));assert.deepEqual(h.execute(approval(b)).result.output,{sku:'B',found:false,quantity:0});
});
test('default lock, scope denial, unknown connector and strict typed fields',()=>{
 assert.throws(()=>createLocalConnectorHost(),/CONNECTOR_HOST_LOCKED/);
 assert.throws(()=>host({scope:{actor:'other',tenant:'local'}}),/INVALID_CONNECTOR_MANIFEST/);
 const h=host();assert.throws(()=>h.prepare({...request(),connectorId:'unknown'}),/CONNECTOR_DENIED/);
 for(const input of [{sku:'A1',extra:true},{sku:1},{sku:'constructor'},{sku:'A1\0'}])assert.throws(()=>h.prepare({...request(),input}),/INVALID_CONNECTOR_DATA/);
});
test('detached scope, inventory, manifest, request and returned review',()=>{
 const items=[{sku:'A1',quantity:7}],owner={...scope},c=createInventoryConnector({scope:owner,items}),h=host({scope:owner,connectors:[c]});
 items[0].quantity=999;owner.actor='other';c.manifest.output[2].type='text';c.invoke=()=>({});const req=request(),r=h.prepare(req);req.input.sku='B';r.manifest.input.sku='C';
 assert.equal(h.execute(approval(r)).result.output.quantity,7);
});
test('cancel, expiry, revocation and close prevent dispatch',()=>{
 let t=100;const h=host({clock:()=>t});const a=h.prepare(request('a'));h.cancel(a.id);assert.throws(()=>h.execute(approval(a)),/CONNECTOR_RUN_INACTIVE/);
 const b=h.prepare(request('b'));t+=300000;assert.equal(h.inspect(b.id).state,'expired');assert.throws(()=>h.execute(approval(b)),/CONNECTOR_RUN_INACTIVE/);
 const c=h.prepare(request('c'));h.revoke('inventory-lookup');assert.equal(h.inspect(c.id).state,'revoked');assert.throws(()=>h.prepare(request('d')),/CONNECTOR_DENIED/);h.close();assert.throws(()=>h.inspect(c.id),/CONNECTOR_HOST_CLOSED/);
});
test('invalid output, verifier rejection, async and exception consume review without receipt',()=>{
 for(const change of [{invoke:()=>({sku:'A1',found:true,quantity:7,secret:'x'})},{verify:()=>false},{invoke:async()=>{throw Error('async');}},{invoke:()=>{throw Error('private');}}]){
  const h=host({connectors:[{...inventory(),...change}]}),r=h.prepare(request()),v=h.execute(approval(r));
  assert.equal(v.state,'failed');assert.equal(v.result,null);assert.equal(v.error,'LOCAL_CONNECTOR_FAILED');assert.throws(()=>h.execute(approval(r)),/CONNECTOR_RUN_INACTIVE/);
 }
});
test('bounded capacity, duplicate registration and invalid schemas',()=>{
 const h=host({maxRuns:1});h.prepare(request());assert.throws(()=>h.prepare(request('new')),/CONNECTOR_CAPACITY/);
 assert.throws(()=>host({connectors:[inventory(),inventory()]}),/INVALID_CONNECTOR_MANIFEST/);
 const c=inventory();c.manifest.input.push({name:'sku',type:'text'});assert.throws(()=>host({connectors:[c]}),/INVALID_CONNECTOR_SCHEMA/);
});
test('new independently implemented adapter requires no host/core change',()=>{
 const connector={manifest:{id:'health-count',version:'1',scope,mode:'local-read-only',input:[],output:[{name:'count',type:'integer'}]},invoke:()=>({count:3}),verify:(_,out)=>out.count===3};
 const h=host({connectors:[inventory(),connector]});const r=h.prepare({eventId:'health',connectorId:'health-count',input:{}});
 assert.deepEqual(h.execute(approval(r)).result.output,{count:3});
});
test('revocation inside trusted callback discards result and cannot revive grant',()=>{
 let h;const c=inventory();const original=c.invoke;c.invoke=input=>{h.revoke('inventory-lookup');return original(input);};h=host({connectors:[c]});const r=h.prepare(request());assert.equal(h.execute(approval(r)).state,'failed');assert.equal(h.inspect(r.id).result,null);
});
