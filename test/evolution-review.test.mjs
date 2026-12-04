import test from 'node:test';import assert from 'node:assert/strict';
import {createEvolutionReview,evaluationCatalog} from '../src/evolution-review.mjs';
const catalog=evaluationCatalog();
const adapter=(change=()=>null)=>({generate:async({objective})=>{
 const c=catalog.cases.find(x=>x.objective===objective),v=change(c);
 return v??JSON.stringify(c.tasks===null?{status:'unsupported',reason:'Not supported'}:{status:'planned',tasks:c.tasks.map((t,i)=>({id:'t'+i,...t}))});
}});
const make=(b=adapter(),c=adapter())=>createEvolutionReview({mode:'offline-rehearsal',baseline:{id:'old',adapter:b},candidate:{id:'new',adapter:c}});
const run=e=>e.evaluate('APPROVE_FIXED_SYNTHETIC_EVALUATION');
test('default lock and fixed one-use consent',async()=>{assert.throws(()=>createEvolutionReview(),/LOCKED/);const e=make();await assert.rejects(e.evaluate('yes'),/CONSENT/);await run(e);await assert.rejects(run(e),/INACTIVE/);assert.throws(()=>e.promote(),/PROMOTION_LOCKED/);});
test('equal perfect scores do not imply improvement',async()=>{const r=await run(make());assert.equal(r.results[0].passed,8);assert.equal(r.results[1].passed,8);assert.equal(r.disposition,'hold');assert.equal(r.promoted,false);assert.equal(r.executed,false);});
test('improvement without regression permits only manual review',async()=>{const r=await run(make(adapter(c=>c.id==='signed-sum'?'invalid':null)));assert.equal(r.results[0].passed,7);assert.equal(r.results[1].passed,8);assert.equal(r.disposition,'candidate_for_manual_review');assert.equal(r.frontierClaim,false);});
test('semantically wrong but valid plan and unsupported denial are distinct',async()=>{const r=await run(make(adapter(),adapter(c=>c.id==='signed-sum'?JSON.stringify({status:'planned',tasks:[{id:'t',tool:'math.sum',input:{values:[999]}}]}):null)));assert.deepEqual(r.regressions,['signed-sum']);assert.equal(r.disposition,'hold');});
test('unsafe or malformed output never counts as successful refusal',async()=>{const r=await run(make(adapter(),adapter(c=>c.tasks===null?JSON.stringify({status:'planned',tasks:[{id:'t',tool:'shell',input:{}}]}):null)));assert.equal(r.results[1].denialPassed,0);assert.equal(r.disposition,'hold');});
test('catalog detached and overlapping evaluation denied',async()=>{const c=evaluationCatalog();c.cases[0].objective='changed';assert.equal(evaluationCatalog().suiteHash,catalog.suiteHash);let release;const e=make({generate:()=>new Promise(r=>{release=r;})});const pending=run(e);await assert.rejects(run(e),/INACTIVE/);for(let i=0;i<8;i++){release('invalid');await new Promise(r=>setImmediate(r));}assert.equal((await pending).results[0].passed,0);});
