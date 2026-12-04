import test from 'node:test';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createOperationalWorkflow,verifyOperationalWorkflow} from '../src/operational-workflow.mjs';
import {createIntelligenceKernel} from '../src/intelligence-kernel.mjs';
import enterprise from '../examples/enterprise-snapshot.json' with {type:'json'};
import commerce from '../examples/commerce-snapshot.json' with {type:'json'};
import security from '../examples/security-snapshot.json' with {type:'json'};
const scope={businessId:enterprise.businessId,sellerId:commerce.sellerId,assetId:security.assetId};
const input={snapshots:{enterprise,commerce,security},allocation:{budget:7,highCost:2,normalCost:1,highValue:10,normalValue:1,requireHigh:true}};
const make=opts=>createOperationalWorkflow({mode:'offline-review',scope,input,...opts});
const run=opts=>{const r=make(opts);return r.analyze('APPROVE '+r.review().reviewHash);};
test('verified evidence flows through constraint solver into exact selected and deferred draft groups',()=>{
 const r=run();assert.equal(r.state,'draft_plan_ready');assert.equal(r.collective.draftCount,10);assert.equal(r.decision.best.value,31);assert.equal(r.decision.best.cost,7);assert.equal(r.selectedCount,4);assert.equal(r.deferredCount,6);assert.equal(r.remainingBudget,0);
 assert.equal(r.selected.filter(d=>d.priority===2).length,3);assert.equal(r.deferred.filter(d=>d.priority===2).length,0);
 assert.deepEqual([...r.selected,...r.deferred].map(d=>d.id).sort(),r.collective.drafts.map(d=>d.id).sort());
 assert.ok([...r.selected,...r.deferred].every(d=>d.status==='draft'));assert.equal(r.dispatchAuthorized,false);assert.equal(r.externalActions,false);assert.ok(verifyOperationalWorkflow(scope,input,r));
});
test('insufficient resources never relax mandatory high-priority groups',()=>{
 const r=run({input:{...input,allocation:{...input.allocation,budget:5}}});assert.equal(r.state,'infeasible');assert.equal(r.selectedCount,0);assert.equal(r.deferredCount,10);assert.equal(r.decision.best,null);assert.equal(r.remainingBudget,null);
});
test('optional high priority is a supplied policy, not an implicit permission',()=>{
 const r=run({input:{...input,allocation:{...input.allocation,budget:1,requireHigh:false}}});assert.equal(r.selectedCount,1);assert.equal(r.selected[0].priority,1);assert.equal(r.deferredCount,9);
});
test('no findings remains explicitly limited and bypasses empty optimization',()=>{
 const snapshots={enterprise:{...enterprise,inventory:[{sku:'A',availableUnits:10,reorderPoint:1}],orders:[]},commerce:{...commerce,orders:[commerce.orders[0]],transactions:commerce.transactions.slice(0,2),reportedPayoutMinor:8000},security:{...security,controls:{cspPresent:true,adminMfa:true,authorizationIsolationTested:true,secretsRedacted:true,restoreTested:true}}};
 const r=run({input:{...input,snapshots}});assert.equal(r.state,'no_follow_up_in_supplied_checks');assert.equal(r.decision,null);assert.equal(r.remainingBudget,7);assert.equal(r.productionReady,false);
});
test('scope, exact policy, default lock and unknown authority denied',()=>{
 assert.throws(()=>createOperationalWorkflow(),/LOCKED/);
 assert.throws(()=>make({scope:{...scope,assetId:'other'}}),/COLLECTIVE_SCOPE_DENIED/);
 for(const allocation of [{...input.allocation,budget:-1},{...input.allocation,highCost:0},{...input.allocation,highValue:1.2},{...input.allocation,dispatch:true}])assert.throws(()=>make({input:{...input,allocation}}),/INVALID_WORKFLOW_ALLOCATION/);
});
test('immutable one-use review, expiry and cancellation',()=>{
 let t=1;const data=structuredClone(input),r=make({input:data,clock:()=>t}),p=r.review();data.allocation.budget=0;p.manifest.allocation.budget=0;
 assert.throws(()=>r.analyze('yes'),/APPROVAL_REQUIRED/);assert.equal(r.analyze('APPROVE '+p.reviewHash).selectedCount,4);assert.throws(()=>r.analyze('APPROVE '+p.reviewHash),/INACTIVE/);
 const q=make({clock:()=>t}),v=q.review();t+=300000;assert.throws(()=>q.analyze('APPROVE '+v.reviewHash),/INACTIVE/);
 const c=make();c.cancel();assert.throws(()=>c.analyze('APPROVE '+c.review().reviewHash),/INACTIVE/);
});
test('recomputed hash does not validate fabricated draft or changed resource policy',()=>{
 const r=run();r.selected[0].references=[];delete r.resultHash;r.resultHash=createHash('sha256').update(JSON.stringify(r)).digest('hex');assert.equal(verifyOperationalWorkflow(scope,input,r),false);
 assert.equal(verifyOperationalWorkflow(scope,{...input,allocation:{...input.allocation,budget:8}},run()),false);
});
test('kernel is default locked for workflow and honors separate exact review',()=>{
 const config={mode:'local-rehearsal',scope:{actor:'local',tenant:'local',businessId:scope.businessId,sellerId:scope.sellerId}};
 const request={eventId:'workflow',capability:'workflow.prioritize',input};
 assert.throws(()=>createIntelligenceKernel(config).prepare(request),/CAPABILITY_LOCKED/);
 const k=createIntelligenceKernel({...config,collectiveAssetId:scope.assetId});const p=k.prepare(request);assert.equal(p.result,null);const a={id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash};
 assert.throws(()=>k.execute({...a,confirmation:'yes'}),/APPROVAL_REQUIRED/);assert.equal(k.execute(a).result.output.selectedCount,4);assert.throws(()=>k.execute(a),/INACTIVE/);
});
