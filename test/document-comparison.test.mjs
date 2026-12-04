import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createDocumentComparison,verifyDocumentComparison} from '../src/document-comparison.mjs';
const scope={actor:'owner',tenant:'local'};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const root=mkdtempSync(join(tmpdir(),'eternyx-comparison-'));
 writeFileSync(join(root,'a.txt'),'alpha beta alpha');writeFileSync(join(root,'b.txt'),'beta\nπ');writeFileSync(join(root,'c.txt'),'alpha beta alpha');writeFileSync(join(root,'d.txt'),'alpha');
 const h=createDocumentComparison({mode:'local-rehearsal',root,scope,allowedFiles:['a.txt','b.txt','c.txt','d.txt'],...opts});
 t.after(()=>{h.close();rmSync(root,{recursive:true,force:true});});return {h,root};
}
function read(h,file,eventId=file.replace('.','-')){const r=h.prepareRead(scope,{eventId,file});const v=h.read(scope,approve(r));assert.equal(v.state,'completed');return v.id;}
const request=(readIds,eventId='compare',query='alpha')=>({eventId,readIds,query});
test('actual approved files and parallel fixed workers yield per-document and aggregate evidence',async t=>{
 const {h}=fixture(t),ids=['a.txt','b.txt','c.txt','d.txt'].map(f=>read(h,f)),r=h.prepare(scope,request(ids.reverse()));
 assert.equal(r.manifest.graph.tasks.length,8);assert.equal(r.result,null);
 await assert.rejects(h.execute(scope,{...approve(r),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=await h.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const v=done.result.comparison;assert.deepEqual(v.documents.map(d=>d.occurrences),[2,0,2,1]);assert.equal(v.total.occurrences,5);
 assert.equal(v.total.words,9);assert.equal(v.distinctContentHashes,3);
 assert.deepEqual(v.withoutMatches,['b.txt']);assert.deepEqual(v.highestOccurrenceFiles,['a.txt','c.txt']);
 assert.equal(h.verify(scope,r.id,done.result),true);assert.equal(verifyDocumentComparison(r.manifest,done.result,scope),true);
 await assert.rejects(h.execute(scope,approve(r)),/RUN_INACTIVE/);
 assert.deepEqual(h.prepare(scope,request(ids)),done);
});
test('unapproved, changed or duplicate source snapshots cannot enter comparison',t=>{
 const {h,root}=fixture(t),a=read(h,'a.txt'),b=h.prepareRead(scope,{eventId:'b',file:'b.txt'});
 assert.throws(()=>h.prepare(scope,request([a,b.id])),/SOURCE_REQUIRED/);
 writeFileSync(join(root,'b.txt'),'changed');assert.equal(h.read(scope,approve(b)).state,'failed');
 assert.throws(()=>h.prepare(scope,request([a,b.id])),/SOURCE_REQUIRED/);
 const duplicate=read(h,'a.txt','another');assert.throws(()=>h.prepare(scope,request([a,duplicate])),/SOURCE_DENIED/);
});
test('literal query and source snapshots are bound to review; later file edits do not change evidence',async t=>{
 const {h,root}=fixture(t),ids=[read(h,'a.txt'),read(h,'b.txt')],r=h.prepare(scope,request(ids));
 assert.throws(()=>h.prepare(scope,request(ids,'compare','beta')),/EVENT_CONFLICT/);
 writeFileSync(join(root,'a.txt'),'changed');
 const done=await h.execute(scope,approve(r));assert.equal(done.state,'completed');assert.equal(done.result.comparison.total.occurrences,2);
 const forged=structuredClone(done.result);forged.comparison.total.occurrences=999;
 const {resultHash,...body}=forged;forged.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(verifyDocumentComparison(r.manifest,forged,scope),false);
 const forgedTask=structuredClone(done.result);forgedTask.receipts[1].output.count=3;
 const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
 forgedTask.receipts[1].outputHash=digest(forgedTask.receipts[1].output);const {resultHash:old,...b}=forgedTask;forgedTask.resultHash=digest(b);
 assert.equal(verifyDocumentComparison(r.manifest,forgedTask,scope),false);
});
test('scope, capacity, expiry and cancellation fail closed',async t=>{
 let time=100;const {h}=fixture(t,{clock:()=>time,maxRuns:2}),ids=[read(h,'a.txt'),read(h,'b.txt')],a=h.prepare(scope,request(ids,'one')),b=h.prepare(scope,request(ids,'two'));
 assert.throws(()=>h.inspect({actor:'other',tenant:'local'},a.id),/SCOPE_DENIED/);
 assert.throws(()=>h.prepare(scope,request(ids,'three')),/CAPACITY/);h.cancel(scope,a.id);
 await assert.rejects(h.execute(scope,approve(a)),/RUN_INACTIVE/);time+=300000;
 assert.equal(h.inspect(scope,b.id).state,'expired');await assert.rejects(h.execute(scope,approve(b)),/RUN_INACTIVE/);
});
test('running cancellation retains capacity until worker cleanup and discards partial output',async t=>{
 const {h}=fixture(t),ids=[read(h,'a.txt'),read(h,'b.txt')],a=h.prepare(scope,request(ids,'one')),b=h.prepare(scope,request(ids,'two'));
 const pending=h.execute(scope,approve(a));assert.equal(h.status(scope).active,true);
 assert.equal(h.cancel(scope,a.id).state,'cancelling');await assert.rejects(h.execute(scope,approve(b)),/BUSY/);
 const stopped=await pending;assert.equal(stopped.state,'cancelled');assert.equal(stopped.result,null);assert.equal(h.status(scope).active,false);
 assert.equal((await h.execute(scope,approve(b))).state,'completed');
});
test('worker timeout cannot produce partial comparison',async t=>{
 const {h}=fixture(t,{timeoutMs:1}),ids=[read(h,'a.txt'),read(h,'b.txt')],r=h.prepare(scope,request(ids));
 const done=await h.execute(scope,approve(r));assert.equal(done.state,'failed');assert.equal(done.result,null);
});
test('default lock, strict bounds and unsupported requests',t=>{
 const {h,root}=fixture(t),ids=[read(h,'a.txt'),read(h,'b.txt')];assert.throws(()=>createDocumentComparison(),/LOCKED/);
 for(const q of [request([ids[0]]),request(ids,'bad',''),request(ids,'bad','x'.repeat(129)),{...request(ids),tool:'shell.exec'}])assert.throws(()=>h.prepare(scope,q),/INVALID_REQUEST/);
 writeFileSync(join(root,'c.txt'),'x'.repeat(4097));assert.throws(()=>h.prepareRead(scope,{eventId:'large',file:'c.txt'}),/READ_DENIED/);
});
