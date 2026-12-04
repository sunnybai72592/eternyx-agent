import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createCognitiveStrategyReview} from '../src/unified-cognitive-strategy.mjs';
const scope={actor:'owner',tenant:'local'};
const claim=id=>({subject:id,predicate:'state',object:'ready'});
const statement=(id,polarity='supports')=>({...claim(id),polarity});
const body=(origin,claims)=>({type:'signed-claims-v1',origin,claims});
const model=(effect=true)=>({nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,effect]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'});
const option=(id,value,required=false,dependsOn=[])=>({id,cost:1,value,required,dependsOn});
const fixtureProblem=()=>({strategy:{baseline:{budget:1,options:[option('a',10),option('b',6)],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[{id:'a',cost:1,value:1},{id:'b',cost:1,value:6}]}]},gates:['a','b'].map(optionId=>({optionId,claim:claim(optionId),causalModel:model(),minimumEffectBps:5000}))});
const approve=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const request=(records,problem=fixtureProblem(),eventId='event')=>({eventId,refs:records.map(({id,revision})=>({id,revision})),consent:CONTEXT_CONSENT,problem});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'cognitive-strategy-')),store=openMemoryStore(join(dir,'memory.sqlite')),memory=store.scope(scope);let time=1000;
 const r=createCognitiveStrategyReview({mode:'offline-review',scope,memoryStore:store,clock:()=>time});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const save=(origin,claims)=>memory.save({kind:'knowledge',title:'Evidence',body:JSON.stringify(body(origin,claims))});
 return {r,store,memory,save,advance:n=>time+=n};
}
test('all three native engines produce an evidence-gated robust strategy',t=>{
 const {r,save}=fixture(t),s=save('one',[statement('a'),statement('b')]);
 const p=r.prepare(request([s]));assert.equal(p.result,null);
 const done=r.execute(approve(p)),out=done.result.report;
 assert.equal(out.state,'candidate_for_manual_review');assert.deepEqual(out.eligibleOptions,['a','b']);
 assert.deepEqual(out.strategy.best.selected,['b']);assert.equal(out.strategy.best.maxRegret,4);
 assert.deepEqual(out.gates[0].causal.conditionalEffect,{numerator:'1',denominator:'1'});
 assert.equal(out.knowledgeAuthenticatesCausalModel,false);assert.equal(out.executed,false);assert.equal(r.verifyReceipt('event',done.result),true);
});
test('contradiction and weak causal effect block otherwise valuable options',t=>{
 const {r,save}=fixture(t),a=save('one',[statement('a'),statement('b')]),b=save('two',[statement('a','opposes')]);
 const p=fixtureProblem();p.gates[1].causalModel=model(false);
 const out=r.execute(approve(r.prepare(request([a,b],p)))).result.report;
 assert.equal(out.state,'hold_no_eligible_options');assert.equal(out.strategy,null);
 assert.deepEqual(out.gates.map(g=>g.reasons),[['knowledge_conflicting_evidence'],['causal_effect_below_threshold']]);
});
test('blocked prerequisite cannot silently remove a required option',t=>{
 const {r,save}=fixture(t),s=save('one',[statement('b')]),p=fixtureProblem();
 p.strategy.baseline.options[1].required=true;p.strategy.baseline.options[1].dependsOn=['a'];
 const out=r.execute(approve(r.prepare(request([s],p)))).result.report;
 assert.equal(out.state,'hold_required_option_blocked');assert.deepEqual(out.blockedRequired,['b']);assert.deepEqual(out.gates[1].reasons,['blocked_prerequisite']);
});
test('impossible causal evidence and empty or infeasible robust plans are explicit',t=>{
 const {r,save}=fixture(t),s=save('one',[statement('a'),statement('b')]),p=fixtureProblem();
 p.gates[0].causalModel.evidence[0].value=true;p.gates[1].causalModel.evidence[0].value=true;
 const a=r.execute(approve(r.prepare(request([s],p)))).result.report;assert.deepEqual(a.gates[0].reasons,['causal_evidence_impossible']);
 const q=fixtureProblem();q.strategy.baseline.budget=0;
 const b=r.execute(approve(r.prepare(request([s],q,'empty')))).result.report;assert.equal(b.state,'hold_empty_strategy');
 q.strategy.baseline.options[0].required=true;
 const c=r.execute(approve(r.prepare(request([s],q,'infeasible')))).result.report;assert.equal(c.state,'hold_no_common_feasible_plan');
});
test('scope, consent, full gate coverage and malformed causal input fail closed',t=>{
 const {r,save,store}=fixture(t),s=save('one',[statement('a'),statement('b')]);assert.throws(()=>createCognitiveStrategyReview(),/LOCKED/);
 assert.throws(()=>r.prepare({...request([s]),consent:'yes'}),/CONSENT_REQUIRED/);
 const foreign=store.scope({actor:'other',tenant:'local'}).save({kind:'knowledge',title:'Foreign',body:JSON.stringify(body('one',[statement('a')]))});
 assert.throws(()=>r.prepare(request([foreign])),/CONTEXT_STALE/);
 const p=fixtureProblem();p.gates.pop();assert.throws(()=>r.prepare(request([s],p)),/GATE_COVERAGE/);
 const q=fixtureProblem();q.gates[0].causalModel.target='missing';assert.throws(()=>r.prepare(request([s],q)),/CAUSAL_/);
});
test('stale memory invalidates reviewed plan, and deletion invalidates receipt verification',t=>{
 const {r,save,memory}=fixture(t),s=save('one',[statement('a'),statement('b')]),p=r.prepare(request([s]));
 const next=memory.update(s.id,s.revision,{kind:'knowledge',title:s.title,body:JSON.stringify(body('one',[statement('b')]))});
 assert.throws(()=>r.execute(approve(p)),/STALE_OR_INVALID/);assert.equal(r.inspect('event').state,'invalidated');
 const q=r.prepare(request([next],fixtureProblem(),'next')),done=r.execute(approve(q));assert.equal(r.verifyReceipt('next',done.result),true);
 memory.remove(next.id,next.revision);assert.equal(r.verifyReceipt('next',done.result),false);
});
test('one-use approval, expiry, cancellation and recomputed-digest tampering denial',t=>{
 const {r,save,advance}=fixture(t),s=save('one',[statement('a'),statement('b')]),p=r.prepare(request([s]));
 assert.throws(()=>r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approve(p));assert.throws(()=>r.execute(approve(p)),/INACTIVE/);
 const fake=structuredClone(done.result);fake.report.state='executed';const {resultHash,...rest}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(rest)).digest('hex');assert.equal(r.verifyReceipt('event',fake),false);
 const q=r.prepare(request([s],fixtureProblem(),'expire'));advance(300000);assert.throws(()=>r.execute(approve(q)),/INACTIVE/);
 const c=r.prepare(request([s],fixtureProblem(),'cancel'));r.cancel('cancel');assert.throws(()=>r.execute(approve(c)),/INACTIVE/);
});
