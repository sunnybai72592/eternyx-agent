import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openMemoryStore} from '../src/memory.mjs';
import {createSpecialistPortfolio,specialistCatalog,verifySpecialistPortfolioResult} from '../src/specialist-portfolio.mjs';
const scope={actor:'operator',tenant:'local'};
const approve=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'specialist-portfolio-')),store=openMemoryStore(join(dir,'memory.sqlite'));let time=1000;
 const memory=store.scope(scope),h=createSpecialistPortfolio({mode:'offline-review',memoryStore:store,scope,clock:()=>time});
 t.after(()=>{h.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const save=(title,body,kind='note')=>memory.save({title,body,kind});
 const a=save('Numbers','{"type":"integer-series","unit":"items","values":[3,7]}','knowledge');
 const b=save('Table','{"type":"integer-table","columns":["units"],"rows":[[2],[5]]}','knowledge');
 const notes=['one','two','three'].map(s=>save(s,s));
 const candidate=(id,goal,records,cost,value,required=false,dependsOn=[])=>({id,goal,refs:records.map(({id,revision})=>({id,revision})),query:null,cost,value,required,dependsOn});
 const input={eventId:'mission',objective:'Resource-aware review',candidates:[candidate('a','numeric_summary',[a],1,2,true),candidate('b','column_totals',[b],2,5,false,['a']),candidate('c','text_profile',notes,2,10,false,['a'])],policy:{budget:5,taskLimit:3,specialistLimits:{quantitative:8,tabular:8,linguistic:8}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 return {h,input,memory,notes,advance:n=>time+=n};
}
test('specialist catalog is fixed and detached',()=>{
 const c=specialistCatalog();assert.deepEqual(c.map(s=>s.id),['quantitative','tabular','linguistic']);c[0].tools.push('shell');assert.equal(specialistCatalog()[0].tools.length,1);
 assert.throws(()=>createSpecialistPortfolio(),/LOCKED/);
});
test('compiled task counts constrain optimization rather than rejecting the unconstrained optimum',t=>{
 const {h,input}=fixture(t),r=h.prepare(input);assert.deepEqual(r.manifest.candidates.map(c=>c.taskCount),[1,1,3]);
 assert.deepEqual(r.manifest.decision.best.selected,['a','b']);assert.equal(r.manifest.decision.best.tasks,2);assert.equal(r.manifest.decision.best.value,7);
 assert.equal(r.manifest.decision.deferred[0].reason,'no_feasible_portfolio_includes_candidate');assert.ok(r.manifest.decision.rejections.taskLimit>0);
});
test('specialist quota excludes high-utility text candidate even with sufficient global capacity',t=>{
 const {h,input}=fixture(t),r=h.prepare({...input,policy:{...input.policy,taskLimit:8,specialistLimits:{quantitative:8,tabular:8,linguistic:2}}});
 assert.deepEqual(r.manifest.decision.best.selected,['a','b']);assert.ok(r.manifest.decision.rejections.specialistLimit>0);
});
test('budget, required dependencies, conflicts and infeasibility are explicit',t=>{
 const {h,input}=fixture(t),r=h.prepare({...input,policy:{...input.policy,taskLimit:8},conflicts:[['b','c']]});
 assert.deepEqual(r.manifest.decision.best.selected,['a','c']);assert.equal(r.manifest.decision.deferred[0].reason,'lower_ranked_feasible_portfolio');
 assert.deepEqual(r.manifest.decision.deferred[0].bestContaining.selected,['a','b']);
 const q=h.prepare({...input,eventId:'no',policy:{...input.policy,budget:0}});assert.equal(q.state,'not_executable');assert.equal(q.manifest.decision.state,'infeasible');
});
test('stable resource tie break prefers lower compiled task count then canonical IDs',t=>{
 const {h,input}=fixture(t);
 const q=h.prepare({...input,candidates:input.candidates.map(c=>c.id==='c'?{...c,value:5}:c),policy:{...input.policy,taskLimit:8},conflicts:[['b','c']]});
 assert.deepEqual(q.manifest.decision.best.selected,['a','b']);
});
test('real selected specialists execute exact reviewed graph and emit measured timing separately',async t=>{
 const {h,input}=fixture(t),r=h.prepare(input);assert.equal(r.result,null);assert.ok(r.metrics.planningMs>=0);
 await assert.rejects(h.execute({...approve(r),confirmation:'no'}),/APPROVAL/);
 const d=await h.execute(approve(r));assert.equal(d.state,'completed',d.error);assert.ok(d.metrics.executionMs>=0);assert.deepEqual(d.result.missionResult.tasks.map(t=>t.receipt.output),[{count:2,sum:10,min:3,max:7},{rowCount:2,totals:[7]}]);
 assert.ok(verifySpecialistPortfolioResult(d.manifest,d.result));assert.equal(d.result.actualResourceUsageMeasured,false);
 await assert.rejects(h.execute(approve(r)),/INACTIVE/);
});
test('deferred candidate revision changes invalidate the entire review',async t=>{
 const {h,input,memory,notes}=fixture(t),r=h.prepare(input);memory.update(notes[0].id,notes[0].revision,{kind:'note',title:notes[0].title,body:'changed'});const d=await h.execute(approve(r));assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('invalid optional goals, unknown dependencies and malformed quotas are denied',t=>{
 const {h,input}=fixture(t);assert.throws(()=>h.prepare({...input,candidates:input.candidates.map(c=>c.id==='c'?{...c,goal:'shell'}:c)}),/SPECIALIST_GOAL/);
 assert.throws(()=>h.prepare({...input,candidates:input.candidates.map(c=>c.id==='c'?{...c,dependsOn:['missing']}:c)}),/UNKNOWN_DEPENDENCY/);
 assert.throws(()=>h.prepare({...input,policy:{...input.policy,specialistLimits:{quantitative:8}}}),/SPECIALIST_POLICY/);
});
test('cancel drains active workers; concurrent execution denied; expiry persists within controller',async t=>{
 const {h,input,advance}=fixture(t),r=h.prepare(input),q=h.prepare({...input,eventId:'next'}),running=h.execute(approve(r));
 h.cancel('mission');await assert.rejects(h.execute(approve(q)),/BUSY/);assert.equal((await running).state,'cancelled');advance(300000);await assert.rejects(h.execute(approve(q)),/INACTIVE/);
});
test('result verifier rejects altered allocation and mismatched compiled graph',async t=>{
 const {h,input}=fixture(t),d=await h.execute(approve(h.prepare(input)));assert.equal(d.state,'completed');
 const r=structuredClone(d.result);r.allocation.value=99;assert.equal(verifySpecialistPortfolioResult(d.manifest,r),false);
 const m=structuredClone(d.manifest);m.mission.graph.tasks[0].input.values[0]=99;assert.equal(verifySpecialistPortfolioResult(m,d.result),false);
});
