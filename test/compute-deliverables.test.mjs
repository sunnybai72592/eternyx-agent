import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openComputeDeliverables} from '../src/compute-deliverables.mjs';
const scope={actor:'owner',tenant:'local'},other={actor:'other',tenant:'local'};
const request=(eventId='compute',values=[12,25,8])=>({eventId,task:{id:'sum',tool:'math.sum',input:{values}}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,options={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-deliverable-')),root=join(dir,'out'),path=join(dir,'ledger.sqlite');
 mkdirSync(root,{mode:0o700});const cfg={mode:'local-rehearsal',root,scope,allowedFiles:['report.json','other.json'],...options};
 const handles=[];const open=()=>{const h=openComputeDeliverables(path,cfg);handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});
 return {open,path,root};
}
async function computed(h,req=request()){
 const r=h.prepareCompute(scope,req),done=await h.runCompute(scope,approve(r));assert.equal(done.state,'completed',done.error);return done;
}
const proposal=(c,eventId='publish',file='report.json')=>({computeId:c.id,eventId,file});
test('actual subprocess to durable JSON artifact requires two separate exact approvals',async t=>{
 const f=fixture(t),h=f.open(),a=h.prepareCompute(scope,request());
 assert.throws(()=>h.preparePublication(scope,proposal(a)),/COMPUTE_REQUIRED/);
 await assert.rejects(h.runCompute(scope,{...approve(a),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const c=await h.runCompute(scope,approve(a));assert.equal(c.state,'completed',c.error);
 const {record:r,report}=h.preparePublication(scope,proposal(c));
 assert.equal(report.processResult.receipt.output.sum,45);assert.equal(existsSync(join(f.root,'report.json')),false);
 assert.throws(()=>h.publish(scope,approve(a)),/RUN_DENIED/);
 assert.throws(()=>h.publish(scope,{...approve(r),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=h.publish(scope,approve(r));assert.equal(done.record.state,'completed');
 assert.deepEqual(JSON.parse(readFileSync(join(f.root,'report.json'),'utf8')),report);
 assert.equal(h.verify(scope,r.id,done.record.result),true);
 assert.throws(()=>h.publish(scope,approve(r)),/PUBLICATION_INACTIVE/);
 assert.equal(h.preparePublication(scope,proposal(c)).record.state,'completed');
});
test('durable history verifies after restart; observations distinguish changed file',async t=>{
 const f=fixture(t),h=f.open(),c=await computed(h),r=h.preparePublication(scope,proposal(c)).record,done=h.publish(scope,approve(r));h.close();
 const b=f.open();assert.deepEqual(b.inspectPublication(scope,r.id),done);assert.equal(b.verify(scope,r.id,done.record.result),true);
 writeFileSync(join(f.root,'report.json'),'changed');assert.equal(b.observe(scope,r.id,'OBSERVE_WITHOUT_RETRY').observation,'different-bytes');
 assert.equal(b.verify(scope,r.id,done.record.result),true);
});
test('pending publication after restart requires explicit fresh computation, then same durable review',async t=>{
 const f=fixture(t),a=f.open(),c=await computed(a),r=a.preparePublication(scope,proposal(c)).record;a.close();
 const b=f.open();assert.throws(()=>b.publish(scope,approve(r)),/FRESH_COMPUTE_REQUIRED/);
 const fresh=await computed(b),same=b.preparePublication(scope,proposal(fresh)).record;
 assert.equal(same.id,r.id);assert.equal(same.reviewHash,r.reviewHash);
 assert.equal(b.publish(scope,approve(same)).record.state,'completed');
});
test('scope, replay conflict, cancellation and revocation deny publication',async t=>{
 const f=fixture(t),h=f.open(),c=await computed(h);
 assert.throws(()=>h.preparePublication(other,proposal(c)),/SCOPE_DENIED/);
 const r=h.preparePublication(scope,proposal(c)).record;
 assert.throws(()=>h.publish(other,approve(r)),/SCOPE_DENIED/);
 assert.throws(()=>h.preparePublication(scope,proposal(c,'publish','other.json')),/EVENT_CONFLICT/);
 h.cancelPublication(scope,r.id);assert.throws(()=>h.publish(scope,approve(r)),/PUBLICATION_INACTIVE/);
 const y=h.preparePublication(scope,proposal(c,'second','other.json')).record;h.revoke(scope,'other.json');
 assert.throws(()=>h.publish(scope,approve(y)),/PUBLICATION_INACTIVE/);
 assert.equal(existsSync(join(f.root,'report.json')),false);
});
test('failed compute cannot generate an artifact review',async t=>{
 const f=fixture(t,{timeoutMs:1}),h=f.open(),r=h.prepareCompute(scope,request());
 const done=await h.runCompute(scope,approve(r));assert.equal(done.state,'failed');
 assert.throws(()=>h.preparePublication(scope,proposal(done)),/COMPUTE_REQUIRED/);
 assert.equal(existsSync(join(f.root,'report.json')),false);
});
test('semantically invalid persisted report denied even after consistent digest rewrite',async t=>{
 const f=fixture(t),h=f.open(),c=await computed(h),r=h.preparePublication(scope,proposal(c)).record;h.close();
 const db=new DatabaseSync(f.path),m=structuredClone(r.manifest),v=JSON.parse(m.content);
 const digest=x=>createHash('sha256').update(x).digest('hex');
 v.processResult.receipt.output.sum=46;
 v.processResult.receipt.outputHash=digest(JSON.stringify(v.processResult.receipt.output));
 const {resultHash,...body}=v.processResult;v.processResult.resultHash=digest(JSON.stringify(body));
 m.content=JSON.stringify(v,null,2)+'\n';m.bytes=Buffer.byteLength(m.content);m.sha256=digest(m.content);
 db.prepare('UPDATE artifact_runs SET manifest=?,review_hash=? WHERE id=?').run(JSON.stringify(m),digest(JSON.stringify(m)),r.id);db.close();
 const b=f.open();assert.throws(()=>b.inspectPublication(scope,r.id),/EVIDENCE_DENIED/);
});
test('default lock and arbitrary deliverable types fail closed',t=>{
 const f=fixture(t),h=f.open();assert.throws(()=>openComputeDeliverables(f.path),/LOCKED/);
 assert.throws(()=>h.preparePublication(scope,{computeId:'missing',eventId:'bad',file:'script.sh'}),/INVALID_REQUEST/);
});
