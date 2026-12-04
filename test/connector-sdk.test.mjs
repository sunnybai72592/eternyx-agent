import test from 'node:test';
import assert from 'node:assert/strict';
import {createConnectorSDK} from '../src/connector-sdk.mjs';
import {createInventoryConnector} from '../src/inventory-connector.mjs';
const scope={actor:'operator',tenant:'local'},permission={connector:'inventory',operation:'lookup',resource:'warehouse-a'};
const req=(eventId='event-1')=>({eventId,...permission,input:{sku:'sku-1'}});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(options={}){
 const adapter=createInventoryConnector([{warehouse:'warehouse-a',sku:'sku-1',quantity:12},{warehouse:'warehouse-b',sku:'sku-1',quantity:90}]);
 return createConnectorSDK({mode:'offline-rehearsal',scope,connectors:[adapter],permissions:[permission],...options});
}
test('default lock and deny-by-default catalog',()=>{
 assert.throws(()=>createConnectorSDK(),/CONNECTOR_SDK_LOCKED/);
 const s=fixture();assert.deepEqual(s.catalog(scope),[{...permission,mode:'offline-read'}]);
 assert.throws(()=>s.prepare(scope,{...req(),resource:'warehouse-b'}),/CONNECTOR_PERMISSION_DENIED/);
 assert.throws(()=>s.prepare(scope,{...req(),operation:'write'}),/CONNECTOR_PERMISSION_DENIED/);
});
test('real independent connector result is verified and one-use',()=>{
 const s=fixture(),r=s.prepare(scope,req());
 assert.equal(r.state,'awaiting_review');assert.equal(s.status(scope).calls,0);
 assert.throws(()=>s.execute(scope,{...approval(r),confirmation:'wrong'}),/CONNECTOR_APPROVAL_REQUIRED/);
 const done=s.execute(scope,approval(r));assert.equal(done.state,'completed');assert.deepEqual(done.result.output,{warehouse:'warehouse-a',sku:'sku-1',quantity:12});
 assert.match(done.result.resultHash,/^[a-f0-9]{64}$/);
 assert.throws(()=>s.execute(scope,approval(r)),/CONNECTOR_REVIEW_INACTIVE/);
 assert.equal(s.status(scope).calls,1);
});
test('scope denial for preparation, inspection, execution, revocation and catalog',()=>{
 const s=fixture(),r=s.prepare(scope,req());
 for(const ctx of [{actor:'other',tenant:'local'},{actor:'operator',tenant:'other'}]){
  for(const fn of [()=>s.prepare(ctx,req()),()=>s.inspect(ctx,r.id),()=>s.execute(ctx,approval(r)),()=>s.revoke(ctx,permission),()=>s.catalog(ctx),()=>s.status(ctx),()=>s.cancel(ctx,r.id)])assert.throws(fn,/CONNECTOR_SCOPE_DENIED/);
 }
 assert.equal(s.inspect(scope,r.id).state,'awaiting_review');
});
test('idempotent events, detached input and result, changed event conflict',()=>{
 const s=fixture(),request=req(),r=s.prepare(scope,request);request.input.sku='changed';r.manifest.input.sku='tampered';
 const again=s.prepare(scope,req());assert.equal(again.id,r.id);
 assert.throws(()=>s.prepare(scope,request),/CONNECTOR_EVENT_CONFLICT/);
 const done=s.execute(scope,approval(again));done.result.output.quantity=999;
 assert.equal(s.inspect(scope,r.id).result.output.quantity,12);
});
test('revocation, expiry and cancellation prevent dispatch',()=>{
 let time=1000;const s=fixture({clock:()=>time}),r=s.prepare(scope,req());
 s.cancel(scope,r.id);assert.throws(()=>s.execute(scope,approval(r)),/CONNECTOR_REVIEW_INACTIVE/);
 const exp=s.prepare(scope,req('expiry'));time+=300000;
 assert.throws(()=>s.execute(scope,approval(exp)),/CONNECTOR_REVIEW_INACTIVE/);
 const rev=s.prepare(scope,req('revoke'));s.revoke(scope,permission);
 assert.equal(s.inspect(scope,rev.id).state,'revoked');assert.throws(()=>s.execute(scope,approval(rev)),/CONNECTOR_REVIEW_INACTIVE/);
 assert.throws(()=>s.prepare(scope,req('new')),/CONNECTOR_PERMISSION_DENIED/);assert.equal(s.status(scope).calls,0);
});
test('independent verifier rejects incorrect output; failures consume budget',()=>{
 const c=createInventoryConnector([{warehouse:'warehouse-a',sku:'sku-1',quantity:12}]);
 c.operations[0].read=()=>({warehouse:'warehouse-a',sku:'sku-1',quantity:13});
 const s=fixture({connectors:[c],maxCalls:1}),r=s.prepare(scope,req());
 const failed=s.execute(scope,approval(r));assert.equal(failed.state,'failed');assert.equal(failed.result,null);
 const next=s.prepare(scope,req('next'));assert.throws(()=>s.execute(scope,approval(next)),/CONNECTOR_CALL_BUDGET/);
});
test('rejects oversized, deep, unsafe, lossy and unexpected data',()=>{
 const s=fixture({maxBytes:1024});
 for(const input of [{sku:'x'.repeat(1500)},JSON.parse('{"__proto__":{}}'),{sku:undefined},{sku:NaN},{sku:-0},{sku:'sku-1',extra:true}]){
  assert.throws(()=>s.prepare(scope,{...req(),input}),/CONNECTOR_DATA_LIMIT|INVALID_CONNECTOR_DATA|INVALID_CONNECTOR_INPUT/);
 }
 let input={sku:'sku-1'};for(let i=0;i<20;i++)input={next:input};assert.throws(()=>s.prepare(scope,{...req(),input}),/CONNECTOR_DATA_LIMIT/);
 assert.equal(s.status(scope).reviews,0);
});
test('review capacity and close remain fail-closed',()=>{
 const s=fixture({maxReviews:1});s.prepare(scope,req());assert.throws(()=>s.prepare(scope,req('second')),/CONNECTOR_REVIEW_CAPACITY/);
 s.close();assert.throws(()=>s.prepare(scope,req()),/CONNECTOR_SDK_CLOSED/);
});
test('another connector can be registered without modifying CORE',()=>{
 const other={id:'metric',operations:[{id:'count',validate:({input})=>input===null,read:()=>({count:3}),verify:(_,out)=>out.count===3}]};
 const s=fixture({connectors:[other],permissions:[{connector:'metric',operation:'count',resource:'demo'}]});
 const r=s.prepare(scope,{eventId:'count',connector:'metric',operation:'count',resource:'demo',input:null});
 assert.equal(s.execute(scope,approval(r)).result.output.count,3);
});
