import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
import {createCommerceReview,verifyCommerceReport} from '../src/commerce-review.mjs';
const sample=JSON.parse(readFileSync(new URL('../examples/commerce-snapshot.json',import.meta.url),'utf8'));
const make=(snapshot=sample,opts={})=>createCommerceReview({mode:'offline-review',sellerId:sample.sellerId,snapshot,...opts});
const run=(s=sample)=>{const w=make(s);return w.reconcile('APPROVE '+w.review().reviewHash);};
test('default lock and seller scope, strict schema',()=>{
 assert.throws(()=>createCommerceReview(),/LOCKED/);
 assert.throws(()=>make(sample,{sellerId:'other'}),/SCOPE_DENIED/);
 for(const s of [{...sample,credentials:'no'},{...sample,currency:'SAR/USD'},{...sample,reportedPayoutMinor:1.2},{...sample,orders:Array(1)},{...sample,transactions:Array(1)}])assert.throws(()=>make(s),/INVALID_COMMERCE/);
});
test('signed fees refunds and adjustments reconcile exact minor-unit totals',()=>{
 const r=run();assert.equal(r.totals.saleMinor,'20000');assert.equal(r.totals.feeMinor,'-3000');assert.equal(r.totals.refundMinor,'-1000');assert.equal(r.totals.adjustmentMinor,'500');
 assert.equal(r.totals.observedTransactionNetMinor,'16500');assert.equal(r.totals.reportedPayoutMinor,'16700');assert.equal(r.totals.payoutDifferenceMinor,'200');assert.equal(r.totals.expectedOrderNetMinor,'15500');
 assert.equal(r.paymentVerified,false);assert.equal(r.marketplaceConnected,false);assert.equal(r.externalActions,false);assert.ok(verifyCommerceReport(sample,r));
});
test('missing order, unmatched transaction, unallocated adjustment and net discrepancy remain distinct',()=>{
 const r=run();assert.deepEqual(r.orders.map(o=>[o.id,o.status,o.differenceMinor]),[['order-A','matched','0'],['order-B','difference','500'],['order-C','no_activity','-2000']]);
 assert.deepEqual(r.exceptions.map(e=>e.kind),['unmatched_transaction','unallocated_adjustment','order_net_difference','missing_order_activity','payout_difference']);assert.equal(r.conclusion,'exceptions_reported');
 assert.equal(r.totals.unmatchedTransactionNetMinor,'2000');assert.equal(r.totals.unallocatedAdjustmentNetMinor,'500');
});
test('balanced supplied records are not verified payments, empty records insufficient',()=>{
 const balanced={...sample,reportedPayoutMinor:8000,orders:[sample.orders[0]],transactions:sample.transactions.slice(0,2)};
 const r=run(balanced);assert.equal(r.conclusion,'balanced_supplied_records');assert.equal(r.paymentVerified,false);assert.deepEqual(r.exceptions,[]);
 assert.equal(run({...sample,orders:[],transactions:[],reportedPayoutMinor:0}).conclusion,'insufficient_activity');
});
test('duplicate IDs and invalid transaction direction, unknown type, noninteger or unscoped entries denied',()=>{
 const t=sample.transactions[0];for(const s of [{...sample,orders:[sample.orders[0],sample.orders[0]]},{...sample,transactions:[t,t]},...([{...t,amountMinor:-1},{...t,kind:'fee',amountMinor:1},{...t,kind:'refund',amountMinor:0},{...t,kind:'payment'},{...t,amountMinor:1.1},{...t,orderId:null},{...t,amountMinor:1e12+1}].map(v=>({...sample,transactions:[v]})))])assert.throws(()=>make(s),/INVALID_/);
});
test('fee credits and negative reported payouts remain exact and bounded',()=>{
 const s={...sample,orders:[{id:'order-A',expectedNetMinor:-900}],transactions:[{id:'credit',orderId:'order-A',kind:'fee_credit',amountMinor:100},{id:'fee',orderId:'order-A',kind:'fee',amountMinor:-1000}],reportedPayoutMinor:-900};
 const r=run(s);assert.equal(r.totals.fee_creditMinor,'100');assert.equal(r.totals.observedTransactionNetMinor,'-900');assert.equal(r.conclusion,'balanced_supplied_records');
 const huge={...sample,orders:[],transactions:Array.from({length:1000},(_,i)=>({id:'t'+i,orderId:null,kind:'adjustment',amountMinor:1e12})),reportedPayoutMinor:0};
 assert.equal(run(huge).totals.observedTransactionNetMinor,'1000000000000000');
});
test('canonical digest, immutable input and exact approval, replay denied',()=>{
 const s=structuredClone(sample),w=make(s),p=w.review();s.transactions[0].amountMinor=1;p.evidence.orders[0].expectedNetMinor=1;
 assert.throws(()=>w.reconcile('APPROVE wrong'),/APPROVAL_REQUIRED/);assert.equal(w.reconcile('APPROVE '+p.reviewHash).totals.observedTransactionNetMinor,'16500');assert.throws(()=>w.reconcile('APPROVE '+p.reviewHash),/INACTIVE/);
 assert.equal(make({...sample,orders:[...sample.orders].reverse(),transactions:[...sample.transactions].reverse()}).review().reviewHash,p.reviewHash);
});
test('expiry, cancellation, clock rollback and tampered report denial',()=>{
 let t=100;const w=make(sample,{clock:()=>t});const p=w.review();t+=300000;assert.throws(()=>w.reconcile('APPROVE '+p.reviewHash),/INACTIVE/);assert.equal(w.review().state,'expired');t--;assert.equal(w.review().state,'expired');
 const a=make();const q=a.review();a.cancel();assert.throws(()=>a.reconcile('APPROVE '+q.reviewHash),/INACTIVE/);
 const b=make(sample,{clock:()=>t});const r=b.review();t--;assert.throws(()=>b.reconcile('APPROVE '+r.reviewHash),/INVALID_CLOCK/);
 const report=run();report.totals.payoutDifferenceMinor='0';assert.equal(verifyCommerceReport(sample,report),false);
});
test('CLI review and reconciliation bind seller and exact evidence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'agent-commerce-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'snapshot.json');writeFileSync(path,JSON.stringify(sample));
 const cli=(...args)=>spawnSync(process.execPath,['src/commerce-review-cli.mjs',...args],{encoding:'utf8',timeout:5000});
 const review=cli('--review',sample.sellerId,path);assert.equal(review.status,0);const {reviewHash}=JSON.parse(review.stdout);
 const done=cli('--reconcile',sample.sellerId,path,reviewHash);assert.equal(done.status,0);assert.ok(verifyCommerceReport(sample,JSON.parse(done.stdout)));
 assert.equal(cli('--review','other',path).status,1);
 writeFileSync(path,JSON.stringify({...sample,reportedPayoutMinor:0}));assert.equal(cli('--reconcile',sample.sellerId,path,reviewHash).status,1);
 writeFileSync(path,'x'.repeat(262145));assert.equal(cli('--review',sample.sellerId,path).status,1);
});
