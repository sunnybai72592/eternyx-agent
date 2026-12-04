import test from 'node:test';import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createCollectiveReview,verifyCollectiveReport} from '../src/collective-review.mjs';
import enterprise from '../examples/enterprise-snapshot.json' with {type:'json'};
import commerce from '../examples/commerce-snapshot.json' with {type:'json'};
import security from '../examples/security-snapshot.json' with {type:'json'};
const scope={businessId:enterprise.businessId,sellerId:commerce.sellerId,assetId:security.assetId},input={enterprise,commerce,security};
const make=(opts={})=>createCollectiveReview({mode:'offline-review',scope,input,...opts});
const run=(opts={})=>{const r=make(opts);return r.analyze('APPROVE '+r.review().reviewHash);};
test('default locked and exact three domain scope binding',()=>{
 assert.throws(()=>createCollectiveReview(),/LOCKED/);
 for(const key of Object.keys(scope))assert.throws(()=>make({scope:{...scope,[key]:'other'}}),/SCOPE_DENIED/);
 assert.throws(()=>make({input:{...input,actions:['purchase']}}),/INVALID_COLLECTIVE_INPUT/);
 assert.throws(()=>make({input:{...input,commerce:{...commerce,reportedPayoutMinor:1.2}}}),/INVALID_COMMERCE/);
});
test('actual three-engine outputs produce ten evidence-linked draft groups',()=>{
 const r=run();assert.equal(r.reports.enterprise.totals.grossMarginMinor,'3600');assert.equal(r.reports.commerce.totals.payoutDifferenceMinor,'200');assert.equal(r.reports.security.counts.gap,1);
 assert.equal(r.draftCount,10);assert.equal(r.disposition,'manual_follow_up_required');
 assert.deepEqual(r.drafts.filter(x=>x.priority===2).map(x=>x.id),['Cyber-review_high_security_gaps','Enterprise-review_unallocated_orders','Finance-review_payout_difference']);
 for(const d of r.drafts){assert.equal(d.status,'draft');assert.ok(d.references.length);assert.equal(d.evidenceHash,r.reports[{Cyber:'security',Enterprise:'enterprise',Finance:'commerce'}[d.engine]].evidenceHash);}
 assert.equal(r.crossSourceLinkageVerified,false);assert.equal(r.sourceAuthenticityVerified,false);assert.equal(r.financialTotalsCombined,false);assert.equal(r.productionReady,false);assert.equal(r.externalActions,false);assert.equal(r.modelUsed,false);assert.ok(verifyCollectiveReport(scope,input,r));
});
test('exact one-use review, snapshot detachment, hash and cancellation',()=>{
 const s=structuredClone(input),r=make({input:s}),p=r.review();s.enterprise.inventory[0].availableUnits=0;p.manifest.evidence.commerce.reportedPayoutMinor=0;
 assert.throws(()=>r.analyze('yes'),/APPROVAL_REQUIRED/);const result=r.analyze('APPROVE '+p.reviewHash);assert.equal(result.reports.commerce.totals.payoutDifferenceMinor,'200');assert.equal(r.review().state,'completed');assert.throws(()=>r.analyze('APPROVE '+p.reviewHash),/INACTIVE/);
 const other=make();other.cancel();assert.throws(()=>other.analyze('APPROVE '+other.review().reviewHash),/INACTIVE/);
});
test('expiry and clock rollback fail closed',()=>{
 let t=100;const r=make({clock:()=>t}),p=r.review();t+=300000;assert.throws(()=>r.analyze('APPROVE '+p.reviewHash),/INACTIVE/);assert.equal(r.review().state,'expired');
 const s=make({clock:()=>t}),q=s.review();t--;assert.throws(()=>s.analyze('APPROVE '+q.reviewHash),/INVALID_CLOCK/);
});
test('recomputed digest cannot disguise incorrect result or invented references',()=>{
 const r=run();r.drafts[0].references=[{checkId:'invented'}];delete r.resultHash;r.resultHash=createHash('sha256').update(JSON.stringify(r)).digest('hex');assert.equal(verifyCollectiveReport(scope,input,r),false);
 assert.equal(verifyCollectiveReport(scope,{...input,commerce:{...commerce,reportedPayoutMinor:0}},run()),false);
});
test('independent currencies are preserved without inventing totals or linkage',()=>{
 const r=run({input:{...input,commerce:{...commerce,currency:'USD'}}});assert.equal(r.reports.enterprise.currency,'SAR');assert.equal(r.reports.commerce.currency,'USD');assert.equal(r.financialTotalsCombined,false);
});
test('unknown evidence and insufficient commerce activity stay visible',()=>{
 const s={...security,controls:{},headers:{},transport:'unknown'},c={...commerce,orders:[],transactions:[],reportedPayoutMinor:0};const r=run({input:{...input,security:s,commerce:c}});
 assert.ok(r.drafts.some(d=>d.action==='collect_missing_security_evidence'));assert.ok(r.drafts.some(d=>d.action==='collect_settlement_activity'));assert.equal(r.reports.commerce.paymentVerified,false);
});
test('no findings does not certify production readiness',()=>{
 const e={...enterprise,inventory:[{sku:'A',availableUnits:10,reorderPoint:1}],orders:[]};
 const c={...commerce,orders:[commerce.orders[0]],transactions:commerce.transactions.slice(0,2),reportedPayoutMinor:8000};
 const s={...security,controls:{cspPresent:true,adminMfa:true,authorizationIsolationTested:true,secretsRedacted:true,restoreTested:true}};
 const r=run({input:{enterprise:e,commerce:c,security:s}});assert.equal(r.draftCount,0);assert.equal(r.disposition,'no_follow_up_in_supplied_checks');assert.equal(r.productionReady,false);
});
test('real bounded CLI review then exact evidence reconciliation',()=>{
 const args=[scope.businessId,scope.sellerId,scope.assetId];const cli=(mode,data,digest=[])=>spawnSync(process.execPath,['src/collective-review-cli.mjs',mode,...args,...digest],{input:data,encoding:'utf8',timeout:10000});
 const p=cli('--review',JSON.stringify(input));assert.equal(p.status,0,p.stderr);const {reviewHash}=JSON.parse(p.stdout);
 const r=cli('--analyze',JSON.stringify(input),[reviewHash]);assert.equal(r.status,0,r.stderr);assert.ok(verifyCollectiveReport(scope,input,JSON.parse(r.stdout)));
 assert.equal(cli('--analyze',JSON.stringify({...input,commerce:{...commerce,reportedPayoutMinor:0}}),[reviewHash]).status,1);
 assert.equal(cli('--review','x'.repeat(262145)).status,1);
});
