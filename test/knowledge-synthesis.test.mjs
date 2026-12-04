import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createKnowledgeSynthesis} from '../src/knowledge-synthesis.mjs';
const scope={actor:'owner',tenant:'local'};
const claim=(object='ready')=>({subject:'asset',predicate:'state',object});
const statement=(polarity,object='ready')=>({...claim(object),polarity});
const body=(origin,claims)=>({type:'signed-claims-v1',origin,claims});
const req=(records,queries=[claim()],eventId='event')=>({eventId,refs:records.map(({id,revision})=>({id,revision})),queries,consent:CONTEXT_CONSENT});
const approve=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'synthesis-')),store=openMemoryStore(join(dir,'memory.sqlite')),memory=store.scope(scope);let time=1000;
 const r=createKnowledgeSynthesis({mode:'offline-review',scope,memoryStore:store,clock:()=>time});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const save=(data,title='Evidence')=>memory.save({kind:'knowledge',title,body:JSON.stringify(data)});
 return {r,store,memory,save,advance:n=>time+=n};
}
test('contradictory claims retain both sides and do not establish truth',t=>{
 const {r,save}=fixture(t),a=save(body('inspection',[statement('supports')])),b=save(body('maintenance',[statement('opposes')]));
 const p=r.prepare(req([a,b]));assert.equal(p.result,null);
 const done=r.execute(approve(p)),f=done.result.report.findings[0];
 assert.equal(f.state,'conflicting_evidence');assert.equal(f.support[0].sourceId,a.id);assert.equal(f.opposition[0].sourceId,b.id);
 assert.equal(f.truthEstablished,false);assert.equal(f.sourceIndependenceVerified,false);assert.equal(r.verifyReceipt('event',done.result),true);
});
test('copied origins count once and same-origin disagreement remains visible',t=>{
 const {r,save}=fixture(t),a=save(body('same',[statement('supports')])),b=save(body('same',[statement('supports'),statement('opposes')])),c=save(body('other',[statement('supports')]));
 const f=r.execute(approve(r.prepare(req([a,b,c])))).result.report.findings[0];
 assert.equal(f.support.length,3);assert.deepEqual(f.declaredOriginCounts,{support:2,opposition:1});assert.deepEqual(f.sharedOrigins,['same']);
});
test('unknown is not false; different object is not automatically contradictory',t=>{
 const {r,save}=fixture(t),a=save(body('one',[statement('supports','ready'),statement('supports','waiting'),statement('opposes','offline')]));
 const done=r.execute(approve(r.prepare(req([a],[claim('unknown'),claim('ready'),claim('waiting'),claim('offline')]))));
 const by=Object.fromEntries(done.result.report.findings.map(f=>[f.claim.object,f.state]));
 assert.deepEqual(by,{offline:'opposition_only',ready:'support_only',unknown:'unknown',waiting:'support_only'});
});
test('scope, consent, typed canonical claim body and duplicate query denied',t=>{
 const {r,save,store,memory}=fixture(t);assert.throws(()=>createKnowledgeSynthesis(),/LOCKED/);
 const a=save(body('one',[statement('supports')]));
 assert.throws(()=>r.prepare({...req([a]),consent:'yes'}),/MEMORY_CONSENT_REQUIRED/);
 const foreign=store.scope({actor:'other',tenant:'local'}).save({kind:'knowledge',title:'Foreign',body:JSON.stringify(body('one',[statement('supports')]))});
 assert.throws(()=>r.prepare(req([foreign])),/CONTEXT_STALE/);
 const malformed=memory.save({kind:'knowledge',title:'Bad',body:'{"type":"signed-claims-v1","origin":"one","origin":"two","claims":[]}'});assert.throws(()=>r.prepare(req([malformed])),/INVALID_SOURCE/);
 const duplicate=save(body('one',[statement('supports'),statement('supports')]));assert.throws(()=>r.prepare(req([duplicate])),/DUPLICATE_CLAIM/);
 assert.throws(()=>r.prepare(req([a],[claim(),claim()])),/DUPLICATE_QUERY/);
});
test('revision changes invalidate approval and later receipt verification',t=>{
 const {r,save,memory}=fixture(t),a=save(body('one',[statement('supports')]));
 const p=r.prepare(req([a])),next=memory.update(a.id,a.revision,{kind:'knowledge',title:a.title,body:JSON.stringify(body('one',[statement('opposes')]))});
 assert.throws(()=>r.execute(approve(p)),/STALE/);assert.equal(r.inspect('event').state,'invalidated');
 const q=r.prepare(req([next],[claim()],'next')),done=r.execute(approve(q));assert.equal(r.verifyReceipt('next',done.result),true);
 memory.remove(next.id,next.revision);assert.equal(r.verifyReceipt('next',done.result),false);
});
test('canonical ordering, exact approval, idempotency, expiry and cancellation',t=>{
 const {r,save,advance}=fixture(t),a=save(body('a',[statement('supports')])),b=save(body('b',[statement('opposes')]));
 const p=r.prepare(req([a,b],[claim(),claim('unknown')]));
 assert.deepEqual(r.prepare(req([b,a],[claim('unknown'),claim()])),p);
 assert.throws(()=>r.prepare(req([a])),/EVENT_CONFLICT/);assert.throws(()=>r.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 advance(300000);assert.throws(()=>r.execute(approve(p)),/INACTIVE/);
 const q=r.prepare(req([a],[claim()],'cancel'));r.cancel('cancel');assert.throws(()=>r.execute(approve(q)),/INACTIVE/);
});
test('fabricated conclusion with recomputed digest is rejected',t=>{
 const {r,save}=fixture(t),a=save(body('a',[statement('supports')])),done=r.execute(approve(r.prepare(req([a]))));
 const fake=structuredClone(done.result);fake.report.findings[0].truthEstablished=true;const {resultHash,...rest}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(rest)).digest('hex');
 assert.equal(r.verifyReceipt('event',fake),false);assert.throws(()=>r.execute(approve(done)),/INACTIVE/);
});
