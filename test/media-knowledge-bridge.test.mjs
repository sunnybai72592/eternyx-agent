import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createMediaRequirementsSession} from '../src/media-requirements.mjs';
import {MEDIA_KNOWLEDGE_CONSENT,createMediaKnowledgeBridge,projectMediaKnowledge,verifyMediaKnowledgeReceipt,synthesizeMediaKnowledge} from '../src/media-knowledge-bridge.mjs';
const scope={actor:'owner',tenant:'local'};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function bmp(value){
 const b=Buffer.alloc(58);b.write('BM');b.writeUInt32LE(58,2);b.writeUInt32LE(54,10);b.writeUInt32LE(40,14);b.writeInt32LE(1,18);b.writeInt32LE(1,22);b.writeUInt16LE(1,26);b.writeUInt16LE(24,28);b.writeUInt32LE(4,34);b.fill(value,54,57);return {format:'bmp24',base64:b.toString('base64')};
}
function wav(value){
 const b=Buffer.alloc(48);b.write('RIFF');b.writeUInt32LE(40,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(4,40);b.writeInt16LE(value,44);b.writeInt16LE(value,46);return {format:'wav16',base64:b.toString('base64')};
}
const rule=(id,sourceId,metric,threshold)=>({id,sourceId,metric,operator:'gte',threshold,compareSourceId:null});
function request(value=255,eventId='source',unknownOnly=false){
 const inputs=[bmp(value),wav(100)],checks=unknownOnly?[rule('unknown','media-2','audio.channel_2_rms',1)]:[rule('image','media-1','image.mean_luminance',128),rule('audio','media-2','audio.channel_1_rms',80),rule('unknown','media-2','audio.channel_2_rms',1)];
 const groups=[{id:'all',mode:'all',checkIds:checks.map(c=>c.id)}],h=createMediaRequirementsSession({mode:'local-rehearsal',scope,clock:()=>1000});
 try{
  const p=h.prepare(scope,{eventId,inputs,checks,groups}),record=h.execute(scope,{reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  return {eventId:'retain',namespace:'sample',record,inputs,expectedSourceReviewHash:p.reviewHash,consent:MEDIA_KNOWLEDGE_CONSENT};
 }finally{h.close();}
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'media-knowledge-')),path=join(dir,'memory.sqlite'),store=openMemoryStore(path),mem=store.scope(scope),sessions=[];let time=1000;
 const make=(extra={})=>{const h=createMediaKnowledgeBridge({mode:'offline-review',scope,memoryStore:store,clock:()=>time,...extra});sessions.push(h);return h;};
 t.after(()=>{for(const h of sessions)h.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {store,mem,path,make,advance:n=>time+=n};
}
const approve=p=>({reviewHash:p.reviewHash,confirmation:'RETAIN '+p.reviewHash});
function commit(h,q){return h.execute(approve(h.prepare(q)));}
test('1: source receipt is independently anchored and recomputed before projection',()=>{
 const q=request(),p=projectMediaKnowledge({...q,scope});
 assert.equal(p.asserted,2);assert.equal(p.unknown,2);assert.equal(p.sourceReviewHash,q.expectedSourceReviewHash);
 const bad=structuredClone(q);bad.record.result.checks[0].observed=0;
 const {resultHash,...body}=bad.record.result;bad.record.result.resultHash=hash(body);
 for(const change of [bad,{...q,expectedSourceReviewHash:'0'.repeat(64)},{...q,inputs:[bmp(0),wav(100)]}])assert.throws(()=>projectMediaKnowledge({...change,scope}),/SOURCE_DENIED/);
});
test('2: exact retention review, no automatic memory writes, no retained original bytes',t=>{
 const {make,mem}=fixture(t),h=make(),p=h.prepare(request());
 assert.equal(mem.list().length,0);assert.equal(JSON.stringify(p).includes('base64'),false);
 assert.throws(()=>h.execute({...approve(p),confirmation:'APPROVE '+p.reviewHash}),/APPROVAL/);
 const r=h.execute(approve(p)),stored=mem.get(r.result.ref.id);assert.equal(r.state,'completed');
 assert.equal(mem.list().length,1);assert.equal(stored.kind,'knowledge');assert.equal(stored.title.includes(r.result.sourceReviewHash),true);
 assert.equal(JSON.stringify(stored).includes('base64'),false);assert.throws(()=>h.execute(approve(p)),/INACTIVE/);
});
test('3: unknown-only result cannot create a claim or memory record',t=>{
 const {make,mem}=fixture(t),h=make(),p=h.prepare(request(255,'unknown',true));
 assert.equal(p.state,'no_assertions');assert.equal(p.manifest.projection.entry,null);assert.equal(p.manifest.projection.unknown,2);
 assert.throws(()=>h.execute(approve(p)),/INACTIVE/);assert.equal(mem.list().length,0);
});
test('4: opposite observations synthesize as conflicting evidence; unknown stays unknown',t=>{
 const {make,store}=fixture(t),a=commit(make(),request(255,'light')),b=commit(make(),request(0,'dark'));
 const q=a.manifest.projection.items.find(x=>x.id==='image').query,u=a.manifest.projection.items.find(x=>x.id==='unknown').query;
 const result=synthesizeMediaKnowledge({mode:'offline-review',scope,memoryStore:store,refs:[a.result.ref,b.result.ref],queries:[q,u],consent:CONTEXT_CONSENT});
 assert.equal(result.findings.find(f=>f.claim.subject===q.subject).state,'conflicting_evidence');
 assert.equal(result.findings.find(f=>f.claim.subject===u.subject).state,'unknown');
 assert.equal(result.sourceAuthenticityVerified,false);
});
test('5: namespace, requirement definition and source-set origin identities are distinct',()=>{
 const a=request(),b=request(255,'another'),p=projectMediaKnowledge({...a,scope}),q=projectMediaKnowledge({...b,scope});
 assert.equal(p.declaredOrigin,q.declaredOrigin);assert.deepEqual(p.items,q.items);
 const renamed=projectMediaKnowledge({...a,namespace:'other',scope});assert.notEqual(renamed.items[0].query.subject,p.items[0].query.subject);
 assert.equal(renamed.declaredOrigin,p.declaredOrigin);
});
test('6: exact scoped deduplication across SQLite connections and sessions preserves existing save behavior',t=>{
 const {make,path,mem}=fixture(t),q=request(),a=commit(make(),q),second=openMemoryStore(path);
 try{
  const b=commit(make({memoryStore:second}),q);assert.deepEqual(a.result.ref,b.result.ref);assert.equal(mem.list().length,1);
  const entry=a.manifest.projection.entry;const ordinary=mem.save(entry);assert.notEqual(ordinary.id,a.result.ref.id);assert.equal(mem.list().length,2);
  const other=second.scope({actor:'other',tenant:'local'}).saveUnique(entry);assert.notEqual(other.id,a.result.ref.id);assert.equal(mem.get(other.id),null);
 }finally{second.close();}
});
test('7: anchored receipt verifies original media, exact projection and stored revision',t=>{
 const {make,mem}=fixture(t),q=request(),r=commit(make(),q),memoryRecord=mem.get(r.result.ref.id);
 const args={manifest:r.manifest,receipt:r.result,record:q.record,inputs:q.inputs,scope,expectedReviewHash:r.reviewHash,expectedSourceReviewHash:q.expectedSourceReviewHash,memoryRecord};
 assert.equal(verifyMediaKnowledgeReceipt(args),true);
 const fake=structuredClone(r.result);fake.entryHash='0'.repeat(64);const {resultHash,...body}=fake;fake.resultHash=hash(body);
 for(const changed of [{receipt:fake},{expectedReviewHash:'0'.repeat(64)},{memoryRecord:{...memoryRecord,revision:2}},{inputs:[bmp(0),wav(100)]}])assert.equal(verifyMediaKnowledgeReceipt({...args,...changed}),false);
});
test('8: changed or deleted memory denies current claim match without claiming media freshness',t=>{
 const {make,mem,store}=fixture(t),h=make(),r=commit(h,request());
 assert.equal(h.assess().memoryStatus,'matches_retained_claims');
 const s=mem.get(r.result.ref.id),next=mem.update(s.id,s.revision,{kind:'note',title:'Changed',body:'Changed'});
 assert.equal(h.assess().memoryStatus,'stale_or_unavailable');assert.equal(h.assess().sourceFreshness,'not_checked');
 assert.throws(()=>synthesizeMediaKnowledge({mode:'offline-review',scope,memoryStore:store,refs:[r.result.ref],queries:[r.manifest.projection.items[0].query],consent:CONTEXT_CONSENT}),/CONTEXT_STALE/);
 mem.remove(next.id,next.revision);assert.equal(h.assess().memoryStatus,'stale_or_unavailable');
});
test('9: scope, explicit retention and selected-context consent are enforced',t=>{
 const {make,store,mem}=fixture(t);assert.throws(()=>createMediaKnowledgeBridge(),/LOCKED/);
 assert.throws(()=>make().prepare({...request(),consent:'yes'}),/REQUEST/);
 assert.throws(()=>make({scope:{actor:'other',tenant:'local'}}).prepare(request()),/SOURCE_DENIED/);
 const r=commit(make(),request());
 assert.throws(()=>synthesizeMediaKnowledge({mode:'offline-review',scope,memoryStore:store,refs:[r.result.ref],queries:[r.manifest.projection.items[0].query],consent:'yes'}),/CONSENT_REQUIRED/);
 assert.equal(mem.list().length,1);
});
test('10: detached source, expiry, cancellation and one-session capacity',t=>{
 const {make,mem,advance}=fixture(t),h=make(),q=request(),p=h.prepare(q);
 assert.throws(()=>h.prepare(q),/CAPACITY/);q.inputs[0].base64='bad';advance(300000);
 assert.equal(h.inspect().state,'expired');assert.throws(()=>h.execute(approve(p)),/INACTIVE/);
 const b=make(),r=b.prepare(request());b.cancel();assert.throws(()=>b.execute(approve(r)),/INACTIVE/);
 const c=make(),original=request(),s=c.prepare(original);original.inputs[0].base64='bad';assert.equal(c.execute(approve(s)).state,'completed');assert.equal(mem.list().length,1);
});
