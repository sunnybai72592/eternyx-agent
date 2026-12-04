import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from '../src/knowledge-mission.mjs';
const scope={actor:'operator',tenant:'local'};
const ref=({id,revision})=>({id,revision});
const obj=(id,goal,records,dependsOn=[],query=null)=>({id,goal,refs:records.map(ref),dependsOn,query});
const req=(objectives,eventId='mission')=>({eventId,objective:'Reviewed knowledge mission',objectives,consent:CONTEXT_CONSENT});
const approval=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'knowledge-mission-')),store=openMemoryStore(join(dir,'memory.sqlite'));let time=1000;
 const memory=store.scope(scope),controller=createKnowledgeMissionController({mode:'offline-review',memoryStore:store,scope,clock:()=>time});
 t.after(()=>{controller.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const a=memory.save({kind:'knowledge',title:'Quantity',body:JSON.stringify({type:'integer-series',unit:'items',values:[2,3,5]})});
 const b=memory.save({kind:'note',title:'Record',body:'stock stock checked'});
 return {store,memory,controller,a,b,advance:n=>time+=n};
}
test('decomposes three explicit objectives into actual verified worker graph with provenance',async t=>{
 const {controller,a,b}=fixture(t);
 const r=controller.prepare(req([obj('inventory','numeric_summary',[a]),obj('profile','text_profile',[b]),obj('search','literal_search',[b],['inventory','profile'],'stock')]));
 assert.equal(r.state,'awaiting_review');assert.equal(r.result,null);
 assert.deepEqual(r.manifest.graph.tasks[2].dependsOn,['inventory--summary','profile--source-1']);
 await assert.rejects(controller.execute({...approval(r),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=await controller.execute(approval(r));assert.equal(done.state,'completed');
 assert.equal(done.result.peakWorkers,2);assert.deepEqual(done.result.tasks.map(x=>x.receipt.output),[{count:3,sum:10,min:2,max:5},{characters:19,words:3,lines:1},{count:2}]);
 assert.ok(done.result.tasks.every(x=>x.threadId>0));assert.equal(done.result.externalActions,false);assert.equal(done.result.modelUsed,false);
 assert.deepEqual(done.result.objectives[2].provenance,[{taskId:'search--source-1',sourceIds:[b.id]}]);assert.ok(verifyKnowledgeMissionResult(done.manifest,done.result));
 await assert.rejects(controller.execute(approval(r)),/INACTIVE/);
});
test('unknown dependencies, cycles, scope violations and arbitrary tools denied',t=>{
 const {controller,a,b,store}=fixture(t);
 assert.throws(()=>controller.prepare(req([obj('a','text_profile',[b],['missing'])])),/INVALID_KNOWLEDGE_DEPENDENCY/);
 assert.throws(()=>controller.prepare(req([obj('a','text_profile',[b],['b']),obj('b','numeric_summary',[a],['a'])])),/DEPENDENCY_CYCLE/);
 assert.throws(()=>controller.prepare(req([obj('a','shell',[b])])),/INVALID_KNOWLEDGE_REQUEST/);
 const foreign=store.scope({actor:'other',tenant:'local'}).save({kind:'note',title:'Private',body:'private'});
 assert.throws(()=>controller.prepare(req([obj('a','text_profile',[foreign])])),/CONTEXT_STALE/);
 assert.throws(()=>createKnowledgeMissionController(),/LOCKED/);
});
test('pre-execution source revision invalidates entire mission',async t=>{
 const {controller,a,b,memory}=fixture(t);const r=controller.prepare(req([obj('a','numeric_summary',[a]),obj('b','text_profile',[b])]));
 memory.remove(b.id,b.revision);const done=await controller.execute(approval(r));assert.equal(done.state,'invalidated');assert.equal(done.result,null);
});
test('source change during execution discards whole result without rerunning',async t=>{
 const {controller,a,b,memory}=fixture(t);const r=controller.prepare(req([obj('a','numeric_summary',[a]),obj('b','text_profile',[b],['a'])]));
 const pending=controller.execute(approval(r));memory.update(b.id,b.revision,{kind:'note',title:b.title,body:'changed'});
 const done=await pending;assert.equal(done.state,'invalidated');assert.equal(done.result,null);
});
test('cancellation drains worker slots; concurrent admission denied',async t=>{
 const {controller,a,b}=fixture(t);const r=controller.prepare(req([obj('a','numeric_summary',[a]),obj('b','text_profile',[b],['a'])]));
 const other=controller.prepare(req([obj('c','text_profile',[b])],'other'));
 const running=controller.execute(approval(r));assert.equal(controller.cancel('mission').state,'cancelled');
 await assert.rejects(controller.execute(approval(other)),/BUSY/);assert.throws(()=>controller.close(),/BUSY/);
 const done=await running;assert.equal(done.state,'cancelled');assert.equal(done.result,null);
 assert.equal((await controller.execute(approval(other))).state,'completed');
});
test('expiry, detached review, event replay and tampered receipt denial',async t=>{
 const {controller,a,advance}=fixture(t);const input=req([obj('a','numeric_summary',[a])]),r=controller.prepare(input);
 r.manifest.graph.tasks[0].input.values[0]=99;const again=controller.prepare(input);assert.equal(again.manifest.graph.tasks[0].input.values[0],2);
 assert.throws(()=>controller.prepare({...input,objective:'changed'}),/EVENT_CONFLICT/);
 advance(300000);await assert.rejects(controller.execute(approval(again)),/INACTIVE/);
 const fresh=controller.prepare(req([obj('a','numeric_summary',[a])],'fresh')),done=await controller.execute(approval(fresh));
 done.result.tasks[0].receipt.output.sum=99;assert.equal(verifyKnowledgeMissionResult(done.manifest,done.result),false);
});
test('aggregate graph limit enforced across otherwise valid child plans',t=>{
 const {controller,b,memory}=fixture(t),c=memory.save({kind:'note',title:'C',body:'c'}),d=memory.save({kind:'note',title:'D',body:'d'});
 assert.throws(()=>controller.prepare(req(['a','b','c'].map(id=>obj(id,'text_profile',[b,c,d])))),/INVALID_GRAPH/);
});
