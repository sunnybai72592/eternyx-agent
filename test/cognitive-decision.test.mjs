import test from 'node:test';import assert from 'node:assert/strict';
import {solveDecision,verifyDecisionReport,validateDecisionProblem} from '../src/cognitive-decision.mjs';
import {createIntelligenceKernel} from '../src/intelligence-kernel.mjs';
import sample from '../examples/decision-problem.json' with {type:'json'};
const clone=()=>structuredClone(sample);
test('two independent strategies agree on optimum and three ranked plans',()=>{
 const r=solveDecision(sample);assert.equal(r.state,'optimal_for_supplied_constraints');assert.deepEqual(r.best,{selected:['engine','foundation','review'],cost:7,value:14});assert.deepEqual(r.alternatives.map(a=>a.value),[14,13,12]);assert.equal(r.feasibleCount,4);assert.equal(r.remainingBudget,0);assert.equal(r.modelUsed,false);assert.ok(verifyDecisionReport(sample,r));
});
test('required conflicting alternatives are infeasible, never silently relaxed',()=>{
 const p=clone();p.options[1].required=true;p.options[3].required=true;const r=solveDecision(p);assert.equal(r.state,'infeasible');assert.equal(r.best,null);assert.equal(r.feasibleCount,0);assert.equal(r.remainingBudget,null);
});
test('empty selection and budget exhaustion handled exactly',()=>{
 const p={budget:0,options:[{id:'a',cost:1,value:1,required:false,dependsOn:[]}],conflicts:[]};assert.deepEqual(solveDecision(p).best,{selected:[],cost:0,value:0});p.options[0].required=true;assert.equal(solveDecision(p).state,'infeasible');
});
test('canonical normalization, ties and detached output',()=>{
 const p={budget:1,options:['b','a'].map(id=>({id,cost:1,value:1,required:false,dependsOn:[]})),conflicts:[]};const r=solveDecision(p);assert.deepEqual(r.best.selected,['a']);p.options.reverse();assert.deepEqual(solveDecision(p),r);r.best.value=123;assert.equal(verifyDecisionReport(p,r),false);
 const s=clone();s.options.reverse();s.conflicts[0].reverse();assert.deepEqual(solveDecision(s),solveDecision(sample));
});
test('lower cost wins equal value; dependency transitivity respected',()=>{
 const p={budget:4,options:[{id:'a',cost:1,value:0,required:false,dependsOn:[]},{id:'b',cost:1,value:0,required:false,dependsOn:['a']},{id:'c',cost:2,value:8,required:false,dependsOn:['b']},{id:'d',cost:3,value:8,required:false,dependsOn:[]}],conflicts:[]};
 assert.deepEqual(solveDecision(p).best,{selected:['d'],cost:3,value:8});p.options[3].cost=5;assert.deepEqual(solveDecision(p).best.selected,['a','b','c']);
});
test('invalid schemas, duplicate IDs, cyclic or unknown prerequisites and conflicts rejected',()=>{
 const a=clone();a.options[0].dependsOn=['review'];assert.throws(()=>solveDecision(a),/DEPENDENCY_CYCLE/);
 const b=clone();b.options[0].dependsOn=['unknown'];assert.throws(()=>solveDecision(b),/UNKNOWN_DEPENDENCY/);
 const c=clone();c.options.push(c.options[0]);assert.throws(()=>solveDecision(c),/INVALID_DECISION_OPTION/);
 const d=clone();d.conflicts.push([...d.conflicts[0]].reverse());assert.throws(()=>solveDecision(d),/INVALID_DECISION_CONFLICT/);
 for(const p of [{...sample,command:'shell'},{...sample,budget:1.5},{...sample,options:Array(1)},{...sample,conflicts:[['engine','engine']]}])assert.throws(()=>validateDecisionProblem(p),/INVALID_DECISION/);
});
test('maximum bounded search and deterministic generated cases',()=>{
 const options=Array.from({length:14},(_,i)=>({id:'t'+i,cost:1,value:1,required:false,dependsOn:[]}));
 const r=solveDecision({budget:14,options,conflicts:[]});assert.equal(r.candidateSubsets,16384);assert.equal(r.feasibleCount,16384);assert.equal(r.best.value,14);assert.throws(()=>solveDecision({budget:15,options:[...options,{...options[0],id:'extra'}],conflicts:[]}),/INVALID_DECISION_PROBLEM/);
 for(let seed=1;seed<=30;seed++){const p={budget:seed%9,options:Array.from({length:6},(_,i)=>({id:'x'+i,cost:(seed+i)%4+1,value:(seed*i)%11,required:i===0&&seed%3===0,dependsOn:i>0&&(seed+i)%3===0?['x'+(i-1)]:[]})),conflicts:seed%2===0?[['x0','x4']]:[]};assert.ok(verifyDecisionReport(p,solveDecision(p)));}
});
test('reviewed kernel admission, exact approval, replay denial and invalid problem rejection',()=>{
 const k=createIntelligenceKernel({mode:'local-rehearsal',scope:{actor:'local',tenant:'local',businessId:'store',sellerId:'seller'}});
 assert.throws(()=>k.prepare({eventId:'bad',capability:'cognitive.optimize',input:{...sample,budget:-1}}),/INVALID_DECISION_PROBLEM/);
 const r=k.prepare({eventId:'good',capability:'cognitive.optimize',input:sample});assert.equal(r.result,null);
 const a={id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash};
 assert.throws(()=>k.execute({...a,confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=k.execute(a);assert.equal(done.state,'completed');assert.ok(verifyDecisionReport(sample,done.result.output));assert.throws(()=>k.execute(a),/INACTIVE/);
});
