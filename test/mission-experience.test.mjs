import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
import {openMemoryStore} from '../src/memory.mjs';
import {createMissionExperience,EXPERIENCE_CONSENT} from '../src/mission-experience.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
const owner={actor:'operator',tenant:'local'};
const other={actor:'other',tenant:'local'};
const plan={objective:'Inventory total',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:[3,7]}}]};
const request=r=>({eventId:r.eventId,sourceReviewHash:r.reviewHash,sourceResultHash:r.result?.resultHash??'a'.repeat(64),consent:EXPERIENCE_CONSENT});
const approval=p=>({reviewHash:p.reviewHash,confirmation:'RETAIN '+p.reviewHash});
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-experience-')),sourcePath=join(dir,'missions.sqlite'),memoryPath=join(dir,'memory.sqlite');
 const source=openDurableDataflow(sourcePath,{mode:'local-rehearsal',scope:owner});
 const memoryStore=openMemoryStore(memoryPath),memory=memoryStore.scope(owner);
 let clock=1000;const bridges=[];
 const open=(options={})=>{const b=createMissionExperience({mode:'offline-review',scope:owner,source,memoryStore,clock:()=>clock,...options});bridges.push(b);return b;};
 t.after(()=>{for(const b of bridges)b.close();source.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 const pending=source.prepare({eventId:'inventory',plan});
 const done=await source.execute({eventId:pending.eventId,reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});
 assert.equal(done.state,'completed');
 return {source,memoryStore,memory,memoryPath,sourcePath,open,done,advance:n=>clock+=n};
}
test('locked by default and no retention without exact consent and approval',async t=>{
 const f=await fixture(t),b=f.open();
 assert.throws(()=>createMissionExperience(),/LOCKED/);
 assert.throws(()=>b.prepare({...request(f.done),consent:'yes'}),/CONSENT/);
 const p=b.prepare(request(f.done));assert.equal(p.state,'awaiting_review');assert.equal(f.memory.list().length,0);
 assert.throws(()=>b.retain({...approval(p),confirmation:'yes'}),/APPROVAL/);
 assert.equal(f.memory.list().length,0);
 const result=b.retain(approval(p));assert.equal(result.state,'completed');assert.equal(f.memory.list().length,1);
 assert.equal(result.result.executionAuthorized,false);
 assert.throws(()=>b.retain(approval(p)),/INACTIVE/);
});
test('only completed exact source hashes in same scope are eligible',async t=>{
 const f=await fixture(t),b=f.open(),pending=f.source.prepare({eventId:'pending',plan});
 assert.throws(()=>b.prepare(request(pending)),/SOURCE_DENIED/);
 assert.throws(()=>b.prepare({...request(f.done),sourceResultHash:'b'.repeat(64)}),/SOURCE_DENIED/);
 assert.throws(()=>f.open({scope:other}).prepare(request(f.done)),/SOURCE_DENIED/);
 assert.equal(f.memory.list().length,0);
});
test('tampered source receipt is refused even from a supplied trusted interface',async t=>{
 const f=await fixture(t),fake=structuredClone(f.done);fake.result.dataflowResult.tasks[0].receipt.output.sum=999;
 const b=f.open({source:{inspect:()=>fake}});
 assert.throws(()=>b.prepare(request(f.done)),/SOURCE_DENIED/);
});
test('source is rechecked at retention and failure consumes approval',async t=>{
 const f=await fixture(t);let current=f.done;
 const b=f.open({source:{inspect:()=>current}}),p=b.prepare(request(f.done));
 current={...f.done,state:'interrupted'};
 assert.throws(()=>b.retain(approval(p)),/SOURCE_DENIED/);assert.equal(b.inspect().state,'failed');assert.equal(f.memory.list().length,0);
 current=f.done;assert.throws(()=>b.retain(approval(p)),/INACTIVE/);
});
test('retained experience survives reopening and repeated reviewed retention deduplicates',async t=>{
 const f=await fixture(t),b=f.open(),a=b.retain(approval(b.prepare(request(f.done))));
 const source=openDurableDataflow(f.sourcePath,{mode:'local-rehearsal',scope:owner}),mem=openMemoryStore(f.memoryPath);
 try{
  const reopened=f.open({source,memoryStore:mem}),found=reopened.search('inventory');
  assert.equal(found.length,1);assert.deepEqual(found[0].ref,a.result.ref);
  assert.equal(found[0].experience.verifiedExecution,true);assert.equal(found[0].experience.semanticObjectiveVerified,false);
  assert.equal(Object.hasOwn(found[0].experience.tasks[0],'input'),false);assert.equal(Object.hasOwn(found[0].experience.tasks[0],'output'),false);
  const again=reopened.retain(approval(reopened.prepare(request(f.done))));
  assert.deepEqual(again.result.ref,a.result.ref);assert.equal(mem.scope(owner).list().length,1);
 }finally{mem.close();source.close();}
});
test('retrieval rejects forged and modified entries even with a matching title',async t=>{
 const f=await fixture(t),b=f.open(),a=b.retain(approval(b.prepare(request(f.done)))),r=f.memory.get(a.result.ref.id);
 f.memory.save({kind:r.kind,title:r.title,body:r.body.replace('Inventory total','Forged inventory total')});
 f.memory.save({kind:'note',title:'Inventory total',body:'Unverified note'});
 assert.equal(b.search('inventory').length,1);
 f.memory.update(r.id,r.revision,{kind:r.kind,title:r.title,body:r.body.replace('Inventory total','Changed inventory total')});
 assert.deepEqual(b.search('inventory'),[]);
 assert.throws(()=>b.selectedContext([a.result.ref],CONTEXT_CONSENT),/CONTEXT_STALE/);
});
test('selected context requires explicit current reference consent and revalidated source',async t=>{
 const f=await fixture(t),b=f.open(),a=b.retain(approval(b.prepare(request(f.done))));
 assert.throws(()=>b.selectedContext([a.result.ref],'yes'),/MEMORY_CONSENT_REQUIRED/);
 const context=b.selectedContext([a.result.ref],CONTEXT_CONSENT);
 assert.equal(context.sourceRevalidated,true);assert.equal(context.executionAuthorized,false);
 assert.equal(JSON.parse(context.context)[0].id,a.result.ref.id);
 const note=f.memory.save({kind:'note',title:'Inventory',body:'Not a receipt'});
 assert.throws(()=>b.selectedContext([{id:note.id,revision:note.revision}],CONTEXT_CONSENT),/CONTEXT_UNVERIFIED/);
 const unavailable=f.open({source:{inspect(){throw Error('Unavailable')}}});
 assert.deepEqual(unavailable.search('inventory'),[]);
 assert.throws(()=>unavailable.selectedContext([a.result.ref],CONTEXT_CONSENT),/CONTEXT_UNVERIFIED/);
});
test('scope isolation and deletion are honored by retrieval',async t=>{
 const f=await fixture(t),b=f.open(),a=b.retain(approval(b.prepare(request(f.done))));
 assert.deepEqual(f.open({scope:other}).search('inventory'),[]);
 f.memory.remove(a.result.ref.id,a.result.ref.revision);assert.deepEqual(b.search('inventory'),[]);
 assert.throws(()=>b.selectedContext([a.result.ref],CONTEXT_CONSENT),/CONTEXT_STALE/);
});
test('expiry and cancellation do not retain experience',async t=>{
 const f=await fixture(t),b=f.open(),p=b.prepare(request(f.done));
 f.advance(300000);assert.throws(()=>b.retain(approval(p)),/INACTIVE/);
 assert.equal(b.inspect().state,'expired');
 const c=f.open(),q=c.prepare(request(f.done));c.cancel();assert.throws(()=>c.retain(approval(q)),/INACTIVE/);
 assert.equal(f.memory.list().length,0);
});
