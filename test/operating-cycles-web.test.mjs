import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openOperatingCycles} from '../src/operating-cycles.mjs';
import {operatingCycleScope} from '../src/operations-api.mjs';
import {startLocalWeb} from '../src/local-web.mjs';
async function launch(options={}){
 const w=await startLocalWeb({port:0,...options});
 const {token}=await(await fetch(w.origin+'/api/session')).json();
 return {w,post:(path,body,headers={})=>fetch(w.origin+'/api/operations/'+path,{method:'POST',headers:{Origin:w.origin,'Content-Type':'application/json','X-Eternyx-Token':token,...headers},body:JSON.stringify(body)})};
}
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('operating cycle UI is present but routes default disabled',async t=>{
 const {w,post}=await launch();t.after(()=>w.close());
 const c=await(await post('catalog',{})).json();assert.equal(c.cyclesEnabled,false);
 assert.equal((await post('cycles/list',{})).status,400);
 const html=await(await fetch(w.origin+'/operations')).text();assert.match(html,/id="cycle-form"/);assert.match(html,/id="submit-cycle" disabled/);assert.match(html,/id="personalization"/);
});
test('restart-safe HTTP cycle review, result comparison, compact history and replay denial',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'cycle-web-')),path=join(dir,'cycle.sqlite');let store,session;
 t.after(async()=>{await session?.w.close();store?.close();rmSync(dir,{recursive:true,force:true});});
 store=openOperatingCycles(path,{mode:'offline-review',scope:operatingCycleScope()});session=await launch({cycleStore:store});
 let {post}=session;const c=await(await post('catalog',{})).json();assert.equal(c.cyclesEnabled,true);
 const input=c.examples['workflow.prioritize'];
 for(const headers of [{Origin:'https://example.test'},{'X-Eternyx-Token':'wrong'}])assert.equal((await post('cycles/submit',{eventId:'first',input},headers)).status,403);
 const r=await(await post('cycles/submit',{eventId:'first',input})).json();assert.equal(r.state,'awaiting_review');assert.equal(r.result,null);
 assert.equal((await post('cycles/analyze',{...approval(r),confirmation:'no'})).status,400);
 assert.equal((await post('cycles/submit',{eventId:'second',input})).status,400);
 await session.w.close();store.close();
 store=openOperatingCycles(path,{mode:'offline-review',scope:operatingCycleScope()});session=await launch({cycleStore:store});post=session.post;
 assert.deepEqual(await(await post('cycles/inspect',{eventId:'first'})).json(),r);
 const first=await(await post('cycles/analyze',approval(r))).json();assert.equal(first.state,'completed');assert.equal(first.result.workflow.selectedCount,4);
 assert.equal((await post('cycles/analyze',approval(r))).status,400);
 const changed=structuredClone(input);changed.snapshots.security.controls.adminMfa=true;
 const r2=await(await post('cycles/submit',{eventId:'second',input:changed})).json();assert.equal(r2.manifest.previousResultHash,first.result.resultHash);
 const second=await(await post('cycles/analyze',approval(r2))).json();assert.equal(second.result.changes.find(x=>x.id==='Cyber-review_high_security_gaps').state,'not_reported_in_current_snapshot');assert.equal(second.result.remediationVerified,false);
 const {records}=await(await post('cycles/list',{})).json();assert.equal(records.length,2);assert.equal(records[0].summary.selectedCount,4);assert.equal(Object.hasOwn(records[0],'manifest'),false);assert.equal(Object.hasOwn(records[0],'result'),false);
 const r3=await(await post('cycles/submit',{eventId:'third',input})).json();assert.equal((await(await post('cycles/cancel',{eventId:r3.eventId})).json()).state,'cancelled');
 assert.equal((await post('cycles/analyze',approval(r3))).status,400);
});
test('wrong cycle scope and account-only co-configuration denied',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'cycle-isolation-'));const store=openOperatingCycles(join(dir,'cycle.sqlite'),{mode:'offline-review',scope:{...operatingCycleScope(),actor:'other'}});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 await assert.rejects(startLocalWeb({port:0,cycleStore:store}),/CYCLE_SCOPE_DENIED/);
 await assert.rejects(startLocalWeb({port:0,cycleStore:store,accountOptions:{}}),/ACCOUNT_PREVIEW_ISOLATION/);
});
