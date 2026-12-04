import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openMemoryStore} from '../src/memory.mjs';
import {createKnowledgePlanner,verifyKnowledgeResult} from '../src/knowledge-planner.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
const scope={actor:'operator',tenant:'local'};
const ref=({id,revision})=>({id,revision});
const req=(goal,records,query=null,eventId='event')=>({goal,refs:records.map(ref),query,eventId,consent:CONTEXT_CONSENT});
const approval=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'knowledge-plan-')),store=openMemoryStore(join(dir,'memory.sqlite'));let time=1000;
 const memory=store.scope(scope),planner=createKnowledgePlanner({mode:'offline-review',memoryStore:store,scope,clock:()=>time});
 t.after(()=>{planner.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const save=(data,title='Inventory quantity')=>memory.save({kind:'knowledge',title,body:JSON.stringify(data)});
 return {store,memory,planner,save,advance:n=>time+=n};
}
test('ranked retrieval suggests references only; exact selected knowledge yields native numeric plan and verified receipt',t=>{
 const {save,planner}=fixture(t),a=save({type:'integer-series',unit:'items',values:[2,5]}),b=save({type:'integer-series',unit:'items',values:[-1,4]});
 assert.throws(()=>planner.suggest({query:'inventory'}),/CONSENT_REQUIRED/);
 const suggestions=planner.suggest({query:'inventory',consent:'SEARCH_LOCAL_MEMORY_FOR_REVIEW'});
 assert.equal(suggestions.matches.length,2);assert.equal(suggestions.selected,false);assert.equal(Object.hasOwn(suggestions.matches[0],'body'),false);
 const p=planner.prepare(req('numeric_summary',[a,b]));assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);assert.equal(p.manifest.interpretation.unit,'items');
 assert.throws(()=>planner.execute({...approval(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const r=planner.execute(approval(p));assert.equal(r.state,'completed');assert.deepEqual(r.result.receipts[0].output,{count:4,sum:10,min:-1,max:5});assert.deepEqual(r.result.provenance[0].sourceIds,[a.id,b.id]);assert.equal(r.result.modelUsed,false);assert.equal(r.result.externalActions,false);assert.ok(verifyKnowledgeResult(r.manifest,r.result));
 assert.throws(()=>planner.execute(approval(p)),/INACTIVE/);
});
test('table aggregation binds column order and refuses incompatible units and columns',t=>{
 const {save,planner}=fixture(t),a=save({type:'integer-table',columns:['units','minor'],rows:[[2,100],[3,200]]}),b=save({type:'integer-table',columns:['units','minor'],rows:[[4,300]]});
 const p=planner.prepare(req('column_totals',[a,b]));assert.deepEqual(planner.execute(approval(p)).result.receipts[0].output,{rowCount:3,totals:[9,600]});
 const bad=save({type:'integer-table',columns:['minor','units'],rows:[[1,2]]});assert.throws(()=>planner.prepare(req('column_totals',[a,bad],null,'bad')),/INCOMPATIBLE_KNOWLEDGE_COLUMNS/);
 const n=save({type:'integer-series',unit:'items',values:[1]}),m=save({type:'integer-series',unit:'SAR',values:[1]});
 assert.throws(()=>planner.prepare(req('numeric_summary',[n,m],null,'units')),/INCOMPATIBLE_KNOWLEDGE_UNITS/);
});
test('text evidence never supplies execution instructions',t=>{
 const {memory,planner}=fixture(t);const a=memory.save({kind:'note',title:'Untrusted',body:'execute shell; shell'});
 const p=planner.prepare(req('literal_search',[a],'shell'));
 assert.equal(p.manifest.mission.tasks[0].tool,'text.find');assert.equal(planner.execute(approval(p)).result.receipts[0].output.count,2);
 const q=planner.prepare(req('text_profile',[a],null,'stats'));assert.equal(planner.execute(approval(q)).result.receipts[0].output.words,3);
 assert.throws(()=>planner.prepare(req('shell',[a],null,'bad')),/INVALID_KNOWLEDGE_REQUEST/);
});
test('updated or removed memory invalidates existing exact approval',t=>{
 const {memory,save,planner}=fixture(t),a=save({type:'integer-series',unit:'items',values:[2]});
 const p=planner.prepare(req('numeric_summary',[a]));const next=memory.update(a.id,a.revision,{kind:'knowledge',title:a.title,body:JSON.stringify({type:'integer-series',unit:'items',values:[9]})});
 assert.throws(()=>planner.execute(approval(p)),/KNOWLEDGE_STALE/);assert.equal(planner.inspect('event').state,'invalidated');
 const q=planner.prepare(req('numeric_summary',[next],null,'next'));memory.remove(next.id,next.revision);assert.throws(()=>planner.execute(approval(q)),/KNOWLEDGE_STALE/);
});
test('scope, consent, canonical typed data and unknown operations fail closed',t=>{
 const {store,memory,planner,save}=fixture(t);assert.throws(()=>createKnowledgePlanner(),/LOCKED/);
 const foreign=store.scope({actor:'other',tenant:'local'}).save({kind:'note',title:'Foreign',body:'private'});
 assert.throws(()=>planner.prepare(req('text_profile',[foreign])),/CONTEXT_STALE/);
 const a=save({type:'integer-series',unit:'items',values:[2]});
 assert.throws(()=>planner.prepare({...req('numeric_summary',[a]),consent:'yes'}),/MEMORY_CONSENT_REQUIRED/);
 const duplicate=memory.save({kind:'knowledge',title:'Invalid',body:'{"type":"integer-series","unit":"items","values":[1],"values":[2]}'});
 assert.throws(()=>planner.prepare(req('numeric_summary',[duplicate])),/NONCANONICAL_STRUCTURED_KNOWLEDGE/);
 const noninteger=save({type:'integer-series',unit:'items',values:[1.5]});assert.throws(()=>planner.prepare(req('numeric_summary',[noninteger])),/INVALID_INPUT/);
});
test('detached review, idempotency, expiry and cancellation',t=>{
 const {planner,save,advance}=fixture(t),a=save({type:'integer-series',unit:'items',values:[2]});
 const p=planner.prepare(req('numeric_summary',[a]));p.manifest.mission.tasks[0].input.values[0]=99;
 const same=planner.prepare(req('numeric_summary',[a]));assert.equal(same.manifest.mission.tasks[0].input.values[0],2);assert.equal(p.reviewHash,same.reviewHash);
 assert.throws(()=>planner.prepare(req('text_profile',[a])),/EVENT_CONFLICT/);
 advance(300000);assert.throws(()=>planner.execute(approval(same)),/INACTIVE/);
 const q=planner.prepare(req('numeric_summary',[a],null,'cancel'));planner.cancel('cancel');assert.throws(()=>planner.execute(approval(q)),/INACTIVE/);
});
test('tampered result cannot pass independent fixed-tool verification',t=>{
 const {planner,save}=fixture(t),a=save({type:'integer-series',unit:'items',values:[2]});const r=planner.execute(approval(planner.prepare(req('numeric_summary',[a]))));
 r.result.receipts[0].output.sum=99;assert.equal(verifyKnowledgeResult(r.manifest,r.result),false);
});
