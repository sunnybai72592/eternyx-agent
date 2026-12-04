import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createAdaptiveMissionController,verifyAdaptiveMissionResult} from '../src/adaptive-mission.mjs';
const scope={actor:'operator',tenant:'local'};
const ref=({id,revision})=>({id,revision});
function candidate(id,goal,records,cost,value,required=false,dependsOn=[],query=null){return {id,goal,refs:records.map(ref),cost,value,required,dependsOn,query};}
const approve=p=>({eventId:p.manifest.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'adaptive-mission-')),store=openMemoryStore(join(dir,'memory.sqlite'));let time=1000;
 const memory=store.scope(scope),controller=createAdaptiveMissionController({mode:'offline-review',memoryStore:store,scope,clock:()=>time});
 t.after(()=>{controller.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const n=memory.save({kind:'knowledge',title:'Units',body:JSON.stringify({type:'integer-series',unit:'items',values:[3,7]})});
 const a=memory.save({kind:'note',title:'Stock',body:'stock checked'}),b=memory.save({kind:'note',title:'Orders',body:'orders open'});
 const candidates=[candidate('a','numeric_summary',[n],2,3,true),candidate('b','text_profile',[a],3,8,false,['a']),candidate('c','literal_search',[b],4,9,false,[],'orders')];
 const input={eventId:'mission',objective:'Allocate review resources',candidates,budget:5,conflicts:[],consent:CONTEXT_CONSENT};
 return {controller,memory,n,a,b,input,advance:n=>time+=n};
}
test('verified allocation selects feasible dependency-closed objectives and executes only reviewed tasks',async t=>{
 const {controller,input}=fixture(t),p=controller.prepare(input);
 assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);assert.deepEqual(p.manifest.selectedIds,['a','b']);assert.deepEqual(p.manifest.deferredIds,['c']);
 assert.equal(p.manifest.decision.best.cost,5);assert.equal(p.manifest.decision.best.value,11);
 assert.deepEqual(p.manifest.mission.graph.tasks[1].dependsOn,['a--summary']);
 await assert.rejects(controller.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const d=await controller.execute(approve(p));assert.equal(d.state,'completed');assert.equal(d.result.missionResult.tasks.length,2);
 assert.equal(d.result.missionResult.tasks[0].receipt.output.sum,10);assert.equal(d.result.actualResourceUsageMeasured,false);assert.equal(d.result.externalActions,false);
 assert.ok(verifyAdaptiveMissionResult(d.manifest,d.result));await assert.rejects(controller.execute(approve(p)),/INACTIVE/);
});
test('infeasible mandatory cost and empty optional selection do not create an executable review',async t=>{
 const {controller,input}=fixture(t);
 const p=controller.prepare({...input,budget:1});assert.equal(p.state,'not_executable');assert.equal(p.manifest.selectionState,'infeasible');assert.equal(p.manifest.mission,null);
 await assert.rejects(controller.execute(approve(p)),/INACTIVE/);
 const q=controller.prepare({...input,eventId:'empty',budget:0,candidates:input.candidates.map(c=>({...c,required:false}))});
 assert.equal(q.manifest.selectionState,'empty_selection');assert.equal(q.state,'not_executable');
});
test('conflicts and invalid dependencies cannot be silently relaxed',t=>{
 const {controller,input}=fixture(t);
 const p=controller.prepare({...input,conflicts:[['a','b']]});assert.deepEqual(p.manifest.selectedIds,['a']);
 assert.throws(()=>controller.prepare({...input,eventId:'cycle',candidates:input.candidates.map(c=>c.id==='a'?{...c,dependsOn:['b']}:c)}),/DECISION_DEPENDENCY_CYCLE/);
});
test('deferred evidence changes invalidate allocation before execution',async t=>{
 const {controller,input,memory,b}=fixture(t);const p=controller.prepare(input);memory.update(b.id,b.revision,{kind:'note',title:b.title,body:'changed'});
 const d=await controller.execute(approve(p));assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('selected evidence changes during real worker execution discard the receipt',async t=>{
 const {controller,input,memory,a}=fixture(t);const p=controller.prepare(input),pending=controller.execute(approve(p));
 memory.update(a.id,a.revision,{kind:'note',title:a.title,body:'changed'});
 const d=await pending;assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('cancellation retains the active slot until child workers drain',async t=>{
 const {controller,input}=fixture(t);const p=controller.prepare(input),q=controller.prepare({...input,eventId:'next'});
 const pending=controller.execute(approve(p));assert.equal(controller.cancel('mission').state,'cancelled');
 await assert.rejects(controller.execute(approve(q)),/BUSY/);assert.throws(()=>controller.close(),/BUSY/);
 assert.equal((await pending).state,'cancelled');assert.equal((await controller.execute(approve(q))).state,'completed');
});
test('task cap is explicit, without silently substituting a different allocation',t=>{
 const {controller,input,a,b,n}=fixture(t);const p=controller.prepare({...input,budget:12,candidates:['a','b','c'].map(id=>candidate(id,'text_profile',[a,b,n],1,3,true))});
 assert.equal(p.manifest.selectionState,'task_limit_exceeded');assert.equal(p.manifest.mission,null);assert.equal(p.state,'not_executable');assert.deepEqual(p.manifest.selectedIds,['a','b','c']);
});
test('exact detached review, expiry, invalid optional evidence and result tamper detection',async t=>{
 const {controller,input,advance}=fixture(t);assert.throws(()=>createAdaptiveMissionController(),/LOCKED/);
 assert.throws(()=>controller.prepare({...input,eventId:'invalid',candidates:input.candidates.map(c=>c.id==='c'?{...c,goal:'shell'}:c)}),/INVALID_KNOWLEDGE_REQUEST/);
 const p=controller.prepare(input);p.manifest.selectedIds.push('c');assert.deepEqual(controller.prepare(input).manifest.selectedIds,['a','b']);
 assert.throws(()=>controller.prepare({...input,budget:6}),/EVENT_CONFLICT/);
 advance(300000);await assert.rejects(controller.execute(approve(p)),/INACTIVE/);
 const q=controller.prepare({...input,eventId:'fresh'}),d=await controller.execute(approve(q));
 d.result.allocatedCost=0;assert.equal(verifyAdaptiveMissionResult(d.manifest,d.result),false);
});
