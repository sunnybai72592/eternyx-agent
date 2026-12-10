import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
import {durableOperatorScope as scope} from '../src/durable-dataflow-operator.mjs';
import {openMemoryStore} from '../src/memory.mjs';
import {createMissionExperience,EXPERIENCE_CONSENT} from '../src/mission-experience.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createModelRouter} from '../src/model-router.mjs';
import {createModelDataflowPlanner} from '../src/model-dataflow-planner.mjs';

const literal=(id,values)=>({id,kind:'literal',tool:'math.sum',input:{values}});
const derived=(id,ids)=>({id,kind:'derived',tool:'math.sum',refs:ids.map(taskId=>({taskId,field:'sum'}))});
const historical={objective:'Historical inventory aggregation',tasks:[literal('a',[123456,2]),literal('b',[3]),derived('c',['a','b'])]};
const objective='Sum current inventory values 4 and 6';
const baseline=[literal('a',[4]),literal('b',[6]),derived('c',['a','b'])],alternative=[literal('a',[4,6])];
const response=tasks=>JSON.stringify({status:'planned',tasks});
const approval=p=>({eventId:p.manifest.eventId,proposalHash:p.proposalHash,confirmation:'RETAIN '+p.proposalHash});
const select=(c,id)=>({originalEventId:c.original.eventId,alternativeEventId:c.alternative.eventId,selectedEventId:id,comparisonHash:c.comparisonHash,confirmation:'SELECT '+id+' '+c.comparisonHash});
async function fixture(t,{mode='good'}={}){
 const dir=mkdtempSync(join(tmpdir(),'experience-planning-')),path=join(dir,'new.sqlite');
 const source=openDurableDataflow(join(dir,'old.sqlite'),{mode:'local-rehearsal',scope});
 const memoryStore=openMemoryStore(join(dir,'memory.sqlite')),memory=memoryStore.scope(scope);
 const bridge=createMissionExperience({mode:'offline-review',scope,source,memoryStore});
 const pending=source.prepare({eventId:'historical',plan:historical});
 const done=await source.execute({eventId:pending.eventId,reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});
 assert.equal(done.state,'completed');
 const retain=bridge.prepare({eventId:done.eventId,sourceReviewHash:done.reviewHash,sourceResultHash:done.result.resultHash,consent:EXPERIENCE_CONSENT});
 const ref=bridge.retain({reviewHash:retain.reviewHash,confirmation:'RETAIN '+retain.reviewHash}).result.ref;
 const requests=[];let time=1000;
 const router=createModelRouter({mode:'local-rehearsal',providers:[{id:'fixture',adapter:{async generate(q){
  requests.push(q);if(requests.length===1)return response(baseline);
  if(mode==='deleted-during-inference')memory.remove(ref.id,ref.revision);
  if(mode==='unsupported')return JSON.stringify({status:'unsupported',reason:'Cannot safely improve'});
  return response(alternative);
 }},maxActive:1}],routes:{planning:'fixture'},maxCalls:2,maxActive:1});
 const planner=createModelDataflowPlanner({mode:'local-rehearsal',router,providerLabel:'fixture',experience:bridge,clock:()=>time,maxAttempts:2});
 t.after(()=>{planner.close();router.close();bridge.close();source.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 const p=await planner.propose({eventId:'baseline',objective,consent:'SEND_OBJECTIVE_TO_LOCAL_MODEL'});
 const input={eventId:'assisted',previousEventId:'baseline',proposalHash:p.proposalHash,refs:[ref],consent:CONTEXT_CONSENT};
 const preview=()=>planner.previewExperience(input);
 const propose=v=>planner.proposeExperienceAlternative({...input,reviewHash:v.reviewHash,confirmation:'USE EXPERIENCE '+v.reviewHash});
 return {planner,bridge,memory,ref,p,input,preview,propose,requests,path,advance:n=>time+=n,store:()=>openDurableDataflow(path,{mode:'local-rehearsal',scope})};
}
test('source-verified graph patterns omit historical literal input and output payloads',async t=>{
 const f=await fixture(t),data=JSON.parse(f.bridge.selectedStrategyContext([f.ref],CONTEXT_CONSENT).context);
 assert.equal(data[0].historicalObjective,historical.objective);
 assert.deepEqual(data[0].tasks[0],{id:'a',kind:'literal',tool:'math.sum',inputFields:['values']});
 assert.deepEqual(data[0].tasks[2].refs,historical.tasks[2].refs);
 assert.equal(data[0].semanticObjectiveVerified,false);
 assert.equal(JSON.stringify(data).includes('123456'),false);
});
test('preview is detached, no model call until exact review of current objective and selected experience',async t=>{
 const f=await fixture(t),v=f.preview();
 assert.equal(f.requests.length,1);assert.equal(f.requests[0].context,undefined);assert.equal(existsSync(f.path),false);
 await assert.rejects(f.planner.proposeExperienceAlternative({...f.input,reviewHash:v.reviewHash,confirmation:'yes'}),/EXPERIENCE_APPROVAL/);
 assert.equal(f.requests.length,1);
 const exactContext=v.manifest.context;v.manifest.context='changed';const a=await f.propose(v);
 assert.equal(a.state,'awaiting_comparison');assert.equal(f.requests[1].objective,objective);assert.equal(f.requests[1].context,exactContext);
 assert.match(f.requests[1].system,/Never copy historical values/);
 assert.equal(a.manifest.alternativeOf.experience.reviewHash,v.reviewHash);
 assert.throws(()=>f.planner.retain(approval(a),f.store),/INACTIVE/);
});
test('experience candidate is compared without asserting improvement; explicit selection and independent execution',async t=>{
 const f=await fixture(t),a=await f.propose(f.preview()),c=f.planner.compare('baseline','assisted');
 assert.equal(c.experienceAssisted,true);assert.equal(c.structuralPreference,'assisted');assert.equal(c.improvementEstablished,false);
 assert.equal(c.semanticEquivalenceVerified,false);
 const chosen=f.planner.select(select(c,'assisted'));
 assert.notEqual(chosen.proposalHash,a.proposalHash);assert.equal(f.planner.inspect('baseline').state,'not_selected');
 f.planner.retain(approval(chosen),f.store);
 const store=f.store();try{
  const p=store.inspect('assisted');assert.equal(p.state,'awaiting_review');
  const done=await store.execute({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  assert.equal(done.state,'completed');assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,10);
 }finally{store.close();}
});
test('deleted source memory between preview and consent refuses before inference',async t=>{
 const f=await fixture(t),v=f.preview();f.memory.remove(f.ref.id,f.ref.revision);
 await assert.rejects(f.propose(v),/CONTEXT_STALE/);assert.equal(f.requests.length,1);
 assert.equal(f.planner.inspect('baseline').state,'awaiting_retention');
});
test('deletion during inference withdraws both candidates',async t=>{
 const f=await fixture(t,{mode:'deleted-during-inference'});
 await assert.rejects(f.propose(f.preview()),/CONTEXT_STALE/);
 assert.equal(f.requests.length,2);assert.equal(f.planner.inspect('baseline').state,'cancelled');assert.equal(f.planner.inspect('assisted').state,'cancelled');
 assert.equal(existsSync(f.path),false);
});
test('source freshness is required for comparison, selection and retention',async t=>{
 const f=await fixture(t);await f.propose(f.preview());const c=f.planner.compare('baseline','assisted');
 const chosen=f.planner.select(select(c,'assisted'));f.memory.remove(f.ref.id,f.ref.revision);
 assert.throws(()=>f.planner.retain(approval(chosen),f.store),/CONTEXT_STALE/);
 assert.equal(f.planner.inspect('assisted').state,'retention_failed');assert.equal(existsSync(f.path),false);
});
test('stale memory blocks comparison and selection',async t=>{
 const f=await fixture(t);await f.propose(f.preview());const c=f.planner.compare('baseline','assisted');
 f.memory.remove(f.ref.id,f.ref.revision);
 assert.throws(()=>f.planner.compare('baseline','assisted'),/CONTEXT_STALE/);
 assert.throws(()=>f.planner.select(select(c,'baseline')),/CONTEXT_STALE/);assert.equal(existsSync(f.path),false);
});
test('ordinary note and duplicate source are excluded from strategy context',async t=>{
 const f=await fixture(t),note=f.memory.save({kind:'note',title:'Inventory',body:'Unverified experience'});
 assert.throws(()=>f.planner.previewExperience({...f.input,refs:[{id:note.id,revision:note.revision}]}),/CONTEXT_UNVERIFIED/);
 const r=f.memory.get(f.ref.id),copy=f.memory.save({kind:r.kind,title:r.title,body:r.body});
 assert.throws(()=>f.bridge.selectedStrategyContext([f.ref,{id:copy.id,revision:copy.revision}],CONTEXT_CONSENT),/DUPLICATE_SOURCE/);
 assert.equal(f.requests.length,1);
});
test('expired baseline or unsupported alternative cannot be silently retained',async t=>{
 const f=await fixture(t,{mode:'unsupported'}),v=f.preview();
 assert.equal((await f.propose(v)).state,'unsupported');
 assert.equal(f.planner.inspect('baseline').state,'cancelled');assert.throws(()=>f.planner.retain(approval(f.p),f.store),/INACTIVE/);
});
test('expired preview never reaches model',async t=>{
 const f=await fixture(t),v=f.preview();f.advance(300000);
 await assert.rejects(f.propose(v),/INACTIVE/);assert.equal(f.requests.length,1);
});
