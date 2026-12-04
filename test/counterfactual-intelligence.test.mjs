import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {analyzeCounterfactuals,verifyCounterfactualReport,createCounterfactualReview} from '../src/counterfactual-intelligence.mjs';
const opt=(id,cost,value,required=false,dependsOn=[])=>({id,cost,value,required,dependsOn});
const problem=()=>({baseline:{budget:5,options:[opt('a',5,10),opt('b',5,7)],conflicts:[]},scenarios:[{id:'stress',budget:5,overrides:[{id:'a',cost:5,value:1},{id:'b',cost:5,value:8}]}]});
const open=(opts={})=>createCounterfactualReview({mode:'offline-review',scope:{actor:'owner',tenant:'local'},...opts});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('minimax regret selects resilient strategy instead of fragile baseline winner',()=>{
 const p=problem(),r=analyzeCounterfactuals(p);
 assert.deepEqual(r.scenarios.map(s=>s.optimal.selected),[['a'],['b']]);
 assert.deepEqual(r.best.selected,['b']);assert.equal(r.best.maxRegret,3);assert.equal(r.best.worstValue,7);
 assert.equal(r.commonFeasibleCount,3);assert.equal(r.baselineOutcomes[1].regret,7);
 assert.equal(r.externalActions,false);assert.equal(r.modelUsed,false);assert.equal(verifyCounterfactualReport(p,r),true);
});
test('required option cannot be silently relaxed under stress',()=>{
 const p=problem();p.baseline.options[0].required=true;p.scenarios[0].budget=4;
 const r=analyzeCounterfactuals(p);assert.equal(r.state,'no_common_feasible_plan');assert.equal(r.best,null);
 assert.equal(r.commonFeasibleCount,0);assert.equal(r.baselineOutcomes[1].feasible,false);assert.equal(r.baselineOutcomes[1].regret,null);
});
test('prerequisites and conflicts hold in all scenario selections',()=>{
 const p={baseline:{budget:6,options:[opt('a',2,1,true),opt('b',3,9,false,['a']),opt('c',2,8,false,['a'])],conflicts:[['b','c']]},scenarios:[{id:'stress',budget:4,overrides:[]}]};
 const r=analyzeCounterfactuals(p);assert.deepEqual(r.best.selected,['a','c']);assert.equal(r.commonFeasibleCount,2);assert.equal(r.baselineOutcomes[1].feasible,false);
 assert.ok(r.alternatives.every(x=>x.selected.includes('a')&&!(x.selected.includes('b')&&x.selected.includes('c'))));
});
test('canonical input permutations and stable ties',()=>{
 const p=problem();p.scenarios.push({id:'another',budget:5,overrides:[]});
 const q=structuredClone(p);q.baseline.options.reverse();q.scenarios.reverse();q.scenarios[1].overrides.reverse();
 assert.deepEqual(analyzeCounterfactuals(p),analyzeCounterfactuals(q));
 const tie={baseline:{budget:1,options:[opt('b',1,1),opt('a',1,1)],conflicts:[]},scenarios:[{id:'same',budget:1,overrides:[]}]};
 assert.deepEqual(analyzeCounterfactuals(tie).best.selected,['a']);
});
test('invalid scenarios, duplicate overrides and hidden constraint changes deny',()=>{
 for(const mutate of [p=>p.scenarios[0].id='baseline',p=>p.scenarios[0].budget=-1,p=>p.scenarios[0].overrides.push(p.scenarios[0].overrides[0]),p=>p.scenarios[0].overrides[0].required=false,p=>p.scenarios[0].overrides[0].id='missing',p=>p.scenarios[0].overrides[0].value=Infinity,p=>p.scenarios.push(...Array.from({length:5},(_,i)=>({id:'s'+i,budget:5,overrides:[]})))]){
  const p=problem();mutate(p);assert.throws(()=>analyzeCounterfactuals(p),/COUNTERFACTUAL_/);
 }
});
test('maximum bounded world/subset count with exact common feasibility',()=>{
 const p={baseline:{budget:14,options:Array.from({length:14},(_,i)=>opt('o'+i,1,1)),conflicts:[]},scenarios:Array.from({length:5},(_,i)=>({id:'s'+i,budget:14,overrides:[]}))};
 const r=analyzeCounterfactuals(p);assert.equal(r.candidateSubsets,16384);assert.equal(r.scenarioCount,6);assert.equal(r.commonFeasibleCount,16384);assert.equal(r.best.selected.length,14);assert.equal(r.best.maxRegret,0);
});
test('default lock, exact review, one use, expiry and cancellation',()=>{
 assert.throws(()=>createCounterfactualReview(),/LOCKED/);
 const r=open(),p=r.prepare(problem());assert.equal(p.result,null);assert.throws(()=>r.execute({...approval(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approval(p));assert.equal(done.state,'completed');assert.throws(()=>r.execute(approval(p)),/INACTIVE/);
 let t=1000;const x=open({clock:()=>t}),a=x.prepare(problem());t+=300000;assert.throws(()=>x.execute(approval(a)),/INACTIVE/);
 const y=open(),b=y.prepare(problem());y.cancel();assert.throws(()=>y.execute(approval(b)),/INACTIVE/);
});
test('independent receipt recomputation rejects forged optimum even with recomputed hash',()=>{
 const r=open(),p=r.prepare(problem()),done=r.execute(approval(p));assert.equal(r.verifyReceipt(done.result),true);
 const fake=structuredClone(done.result);fake.report.best.maxRegret=0;const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(r.verifyReceipt(fake),false);assert.equal(verifyCounterfactualReport(problem(),fake.report),false);
});
