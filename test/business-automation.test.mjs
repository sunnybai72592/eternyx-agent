import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createEnterpriseReview} from '../src/enterprise-review.mjs';
import {createBusinessAutomation} from '../src/business-automation.mjs';
const snapshot=JSON.parse(readFileSync(new URL('../examples/enterprise-snapshot.json',import.meta.url),'utf8'));
const reportFor=s=>{const r=createEnterpriseReview({mode:'offline-review',snapshot:s});return r.analyze('APPROVE '+r.review().reviewHash);};
const report=reportFor(snapshot);
const rules=[{kind:'unallocated_demand_shortfall',enabled:true},{kind:'below_reorder_point',enabled:true},{kind:'negative_gross_margin',enabled:true}];
const input={eventId:'event-1',snapshot,report,rules};
const make=(opts={})=>createBusinessAutomation({mode:'offline-rehearsal',businessId:snapshot.businessId,...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('default lock and scope denied',()=>{
 assert.throws(()=>createBusinessAutomation(),/LOCKED/);
 const w=make({businessId:'other'});assert.throws(()=>w.prepare(input),/SCOPE_DENIED/);
 assert.throws(()=>make().prepare({...input,webhook:'https://example.test'}),/INVALID_AUTOMATION_EVENT/);
});
test('verified enterprise data becomes three exact local draft follow-ups',()=>{
 const w=make(),r=w.prepare(input);assert.equal(r.state,'awaiting_review');assert.equal(r.result,null);
 assert.deepEqual(r.manifest.drafts.map(d=>[d.sku,d.action,d.units]),[['B','review_unallocated_orders',3],['B','review_stock_plan',3],['B','review_product_costs',null]]);
 const done=w.execute(approve(r));assert.equal(done.state,'completed');assert.equal(done.result.draftCount,3);assert.equal(done.result.externalActions,false);assert.equal(done.result.financialMutation,false);assert.equal(done.result.schedulerEnabled,false);
 const {resultHash,...body}=done.result;assert.equal(resultHash,createHash('sha256').update(JSON.stringify(body)).digest('hex'));
});
test('modified or invented evidence rejected',()=>{
 const w=make(),bad=structuredClone(report);bad.alerts[0].units=999;
 assert.throws(()=>w.prepare({...input,report:bad}),/EVIDENCE_DENIED/);
 assert.throws(()=>w.prepare({...input,snapshot:{...snapshot,asOf:'2026-12-03'}}),/EVIDENCE_DENIED/);
 assert.equal(w.capacity().retained,0);
});
test('only fixed rule kinds, explicit booleans and distinct rules accepted',()=>{
 const w=make();for(const r of [[],[{kind:'purchase_order',enabled:true}],[rules[0],rules[0]],[{...rules[0],enabled:'true'}],[{...rules[0],url:'https://example.test'}],Array(1)])assert.throws(()=>w.prepare({...input,rules:r}),/INVALID_AUTOMATION_RULE/);
});
test('rule filtering, no-match and all-disabled rules produce no external actions',()=>{
 const w=make();const r=w.prepare({...input,rules:[{kind:'below_reorder_point',enabled:true}]});assert.equal(w.execute(approve(r)).result.draftCount,1);
 const none=w.prepare({...input,eventId:'event-2',rules:rules.map(r=>({...r,enabled:false}))});assert.equal(w.execute(approve(none)).result.draftCount,0);
});
test('one-time exact approval and detached copies',()=>{
 const w=make(),r=w.prepare(input);assert.throws(()=>w.execute({...approve(r),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 r.manifest.drafts[0].action='purchase_order';const done=w.execute(approve(r));assert.equal(done.result.drafts[0].action,'review_unallocated_orders');
 done.result.drafts[0].units=999;assert.equal(w.inspect(r.id).result.drafts[0].units,3);assert.throws(()=>w.execute(approve(r)),/INACTIVE/);
});
test('idempotent event replay returns same run; conflicting or renamed replay denied',()=>{
 const w=make(),r=w.prepare(input);assert.equal(w.prepare({...input,rules:[...rules].reverse()}).id,r.id);
 assert.throws(()=>w.prepare({...input,rules:[rules[0]]}),/EVENT_CONFLICT/);
 assert.throws(()=>w.prepare({...input,eventId:'other'}),/EVIDENCE_REPLAY/);
 w.execute(approve(r));assert.equal(w.prepare(input).state,'completed');assert.equal(w.capacity().retained,1);
});
test('expiry, cancellation and clock rollback deny',()=>{
 let t=100;const w=make({clock:()=>t}),r=w.prepare(input);t+=300000;
 assert.throws(()=>w.execute(approve(r)),/INACTIVE/);assert.equal(w.inspect(r.id).state,'expired');t--;assert.throws(()=>w.inspect(r.id),/INVALID_CLOCK/);
 const a=make(),p=a.prepare(input);a.cancel(p.id);assert.throws(()=>a.execute(approve(p)),/INACTIVE/);assert.equal(a.prepare(input).state,'cancelled');
});
test('bounded retention fails closed, including terminal runs',()=>{
 const w=make({maxRuns:1}),r=w.prepare(input);w.cancel(r.id);
 const s={...snapshot,asOf:'2026-12-03'};
 assert.throws(()=>w.prepare({...input,eventId:'event-2',snapshot:s,report:reportFor(s)}),/CAPACITY/);
 assert.equal(w.capacity().terminal,1);
});
