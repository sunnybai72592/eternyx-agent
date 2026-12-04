import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
import {createEnterpriseReview,verifyEnterpriseReport} from '../src/enterprise-review.mjs';
const sample=JSON.parse(readFileSync(new URL('../examples/enterprise-snapshot.json',import.meta.url),'utf8'));
const make=(snapshot=sample,opts={})=>createEnterpriseReview({mode:'offline-review',snapshot,...opts});
const run=(s=sample)=>{const a=make(s);return a.analyze('APPROVE '+a.review().reviewHash);};
test('default lock and strict evidence schema',()=>{
 assert.throws(()=>createEnterpriseReview({snapshot:sample}),/LOCKED/);
 for(const s of [{...sample,accountToken:'secret'},{...sample,asOf:'2026-02-30'},{...sample,currency:'SAR/USD'},{...sample,inventory:[]},{...sample,orders:[{...sample.orders[0],status:'pending'}]}])assert.throws(()=>make(s),/INVALID_/);
});
test('fulfilled sales and gross margin exclude cancelled and open orders',()=>{
 const r=run();assert.deepEqual(r.orderCounts,{fulfilled:1,unallocated:1,allocated:1,cancelled:1});assert.deepEqual(r.totals,{fulfilledSalesMinor:'12000',fulfilledCostMinor:'8400',grossMarginMinor:'3600',openOrderValueMinor:'17500'});
 assert.equal(r.externalActions,false);assert.equal(r.financialAccountsAccessed,false);assert.ok(verifyEnterpriseReport(sample,r));
});
test('inventory shortfalls use only unallocated demand; already allocated units not deducted again',()=>{
 const r=run(),[a,b]=r.products;
 assert.equal(a.allocatedUnits,2);assert.equal(a.remainingAfterUnallocatedDemand,7);assert.equal(a.uncoveredUnits,0);
 assert.equal(b.uncoveredUnits,3);assert.equal(b.remainingAfterUnallocatedDemand,0);
 assert.deepEqual(r.alerts,[{sku:'B',kind:'unallocated_demand_shortfall',units:3},{sku:'B',kind:'below_reorder_point',units:3},{sku:'B',kind:'negative_gross_margin',units:null}]);
});
test('duplicate IDs, unknown SKU, duplicate lines, noninteger money and sparse arrays rejected',()=>{
 const o=sample.orders[0],l=o.lines[0];
 for(const s of [{...sample,inventory:[sample.inventory[0],sample.inventory[0]]},{...sample,orders:[o,o]},{...sample,orders:[{...o,lines:[{...l,sku:'unknown'}]}]},{...sample,orders:[{...o,lines:[l,l]}]},{...sample,orders:[{...o,lines:[{...l,quantity:1.1}]}]},{...sample,orders:[{...o,lines:[{...l,unitPriceMinor:-1}]}]},{...sample,orders:[{...o,lines:[{...l,unitCostMinor:1.01}]}]},{...sample,orders:Array(1)},{...sample,inventory:Array(1)}])assert.throws(()=>make(s),/INVALID_/);
});
test('exact integer arithmetic at maximum supported values and negative margin',()=>{
 const s={...sample,inventory:[{sku:'A',availableUnits:0,reorderPoint:0}],orders:Array.from({length:100},(_,i)=>({id:'O'+i,status:'fulfilled',lines:[{sku:'A',quantity:1000,unitPriceMinor:99999999,unitCostMinor:100000000}]}))};
 const r=run(s);assert.equal(r.totals.fulfilledSalesMinor,'9999999900000');assert.equal(r.totals.fulfilledCostMinor,'10000000000000');assert.equal(r.totals.grossMarginMinor,'-100000');assert.equal(r.products[0].fulfilledUnits,100000);
});
test('empty order set yields zero totals and independent stock alerts',()=>{
 const r=run({...sample,orders:[]});assert.deepEqual(r.totals,{fulfilledSalesMinor:'0',fulfilledCostMinor:'0',grossMarginMinor:'0',openOrderValueMinor:'0'});assert.deepEqual(r.alerts,[{sku:'B',kind:'below_reorder_point',units:1}]);
});
test('approval binds exact canonical evidence, snapshots detached and replay denied',()=>{
 const s=structuredClone(sample),w=make(s),p=w.review();s.orders[0].lines[0].quantity=99;p.evidence.inventory[0].availableUnits=0;
 assert.throws(()=>w.analyze('APPROVE wrong'),/APPROVAL_REQUIRED/);assert.equal(w.analyze('APPROVE '+p.reviewHash).totals.grossMarginMinor,'3600');assert.throws(()=>w.analyze('APPROVE '+p.reviewHash),/INACTIVE/);
 const reordered={...sample,inventory:[...sample.inventory].reverse(),orders:[...sample.orders].reverse().map(o=>({...o,lines:[...o.lines].reverse()}))};assert.equal(make(reordered).review().reviewHash,p.reviewHash);
});
test('expiry and cancellation deny and tampered report fails reproducibility',()=>{
 let t=100;const w=make(sample,{clock:()=>t});t+=300000;assert.throws(()=>w.analyze('APPROVE '+w.review().reviewHash),/EXPIRED/);
 const a=make();a.cancel();assert.throws(()=>a.analyze('APPROVE '+a.review().reviewHash),/INACTIVE/);
 const r=run();r.totals.grossMarginMinor='999';assert.equal(verifyEnterpriseReport(sample,r),false);
});
test('actual local CLI reviews fixture then analyzes matching evidence only',t=>{
 const dir=mkdtempSync(join(tmpdir(),'agent-enterprise-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'snapshot.json');writeFileSync(path,JSON.stringify(sample));
 const cli=(...args)=>spawnSync(process.execPath,['src/enterprise-review-cli.mjs',...args],{encoding:'utf8',timeout:5000});
 const review=cli('--review',path);assert.equal(review.status,0);const {reviewHash}=JSON.parse(review.stdout);
 const done=cli('--analyze',path,reviewHash);assert.equal(done.status,0);assert.ok(verifyEnterpriseReport(sample,JSON.parse(done.stdout)));
 writeFileSync(path,JSON.stringify({...sample,asOf:'2026-12-03'}));assert.equal(cli('--analyze',path,reviewHash).status,1);
 writeFileSync(path,'x'.repeat(262145));assert.equal(cli('--review',path).status,1);
});
