import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openDocumentMission,verifyDocumentReport} from '../src/document-mission.mjs';
const scope={actor:'owner',tenant:'local'},other={actor:'other',tenant:'local'};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-doc-mission-')),sourceRoot=join(dir,'input'),outputRoot=join(dir,'output'),db=join(dir,'ledger.sqlite');
 mkdirSync(sourceRoot,{mode:0o700});mkdirSync(outputRoot,{mode:0o700});
 const input=join(sourceRoot,'note.txt'),output=join(outputRoot,'report.json');
 writeFileSync(input,'alpha beta\nalpha π');
 const config={mode:'local-rehearsal',sourceRoot,outputRoot,scope,sourceFiles:['note.txt'],outputFiles:['report.json'],...opts};
 const stores=[];const open=()=>{const h=openDocumentMission(db,config);stores.push(h);return h;};
 t.after(()=>{for(const h of stores)h.close();rmSync(dir,{recursive:true,force:true});});return {open,config,db,input,output,sourceRoot};
}
async function stages(h,analysis={kind:'statistics'}){
 const read=h.prepareRead(scope,{eventId:'read',file:'note.txt'}),v=h.read(scope,approve(read));
 assert.equal(v.state,'completed');
 const a=h.prepareAnalysis(scope,{readId:v.id,eventId:'analyze',analysis}),done=await h.analyze(scope,approve(a));assert.equal(done.state,'completed',done.error);
 return h.preparePublication(scope,{analysisId:done.id,eventId:'publish',file:'report.json'});
}
test('real file, actual subprocess, durable artifact; three exact independent reviews',async t=>{
 const f=fixture(t),h=f.open(),r=h.prepareRead(scope,{eventId:'read',file:'note.txt'});
 assert.equal(r.result,null);assert.throws(()=>h.prepareAnalysis(scope,{readId:r.id,eventId:'analyze',analysis:{kind:'statistics'}}),/SOURCE_REQUIRED/);
 assert.throws(()=>h.read(scope,{...approve(r),confirmation:'no'}),/APPROVAL_REQUIRED/);
 const v=h.read(scope,approve(r)),a=h.prepareAnalysis(scope,{readId:v.id,eventId:'analyze',analysis:{kind:'statistics'}});
 assert.throws(()=>h.preparePublication(scope,{analysisId:a.id,eventId:'publish',file:'report.json'}),/EVIDENCE_REQUIRED/);
 await assert.rejects(h.analyze(scope,{...approve(a),confirmation:'no'}),/APPROVAL_REQUIRED/);
 const done=await h.analyze(scope,approve(a));assert.equal(done.state,'completed',done.error);
 const p=h.preparePublication(scope,{analysisId:a.id,eventId:'publish',file:'report.json'});
 assert.equal(p.report.computeReceipt.receipt.output.words,4);assert.equal(p.report.computeReceipt.receipt.output.lines,2);
 assert.equal(existsSync(f.output),false);assert.throws(()=>h.publish(scope,{...approve(p.record),confirmation:'no'}),/APPROVAL_DENIED/);
 const result=h.publish(scope,approve(p.record));assert.equal(result.record.state,'completed');
 assert.deepEqual(JSON.parse(readFileSync(f.output,'utf8')),p.report);assert.equal(h.verifyPublication(scope,p.record.id,result.record.result),true);
 assert.throws(()=>h.publish(scope,approve(p.record)),/PUBLICATION_INACTIVE/);
});
test('changed source after review denies analysis; no output',t=>{
 const f=fixture(t),h=f.open(),r=h.prepareRead(scope,{eventId:'read',file:'note.txt'});writeFileSync(f.input,'new');
 const v=h.read(scope,approve(r));assert.equal(v.state,'failed');assert.throws(()=>h.prepareAnalysis(scope,{readId:r.id,eventId:'analyze',analysis:{kind:'statistics'}}),/SOURCE_REQUIRED/);assert.equal(existsSync(f.output),false);
});
test('literal count retains reviewed snapshot and detects semantically forged report',async t=>{
 const f=fixture(t),h=f.open(),p=await stages(h,{kind:'literal-count',query:'alpha'});
 assert.equal(p.report.computeReceipt.receipt.output.count,2);
 const forged=structuredClone(p.report),digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 forged.computeReceipt.receipt.output.count=3;forged.computeReceipt.receipt.outputHash=digest(forged.computeReceipt.receipt.output);
 const {resultHash,...body}=forged.computeReceipt;forged.computeReceipt.resultHash=digest(body);
 assert.equal(verifyDocumentReport(forged,scope),false);
 writeFileSync(f.input,'changed later');assert.equal(h.publish(scope,approve(p.record)).record.state,'completed');
 assert.equal(JSON.parse(readFileSync(f.output,'utf8')).sourceReceipt.content,'alpha beta\nalpha π');
});
test('restart requires fresh approved source and compute before pending publication',async t=>{
 const f=fixture(t),a=f.open(),p=await stages(a);a.close();
 const b=f.open();assert.throws(()=>b.publish(scope,approve(p.record)),/FRESH_EVIDENCE_REQUIRED/);
 const same=await stages(b);assert.equal(same.record.reviewHash,p.record.reviewHash);assert.equal(same.record.id,p.record.id);
 const done=b.publish(scope,approve(same.record));b.close();const c=f.open();
 assert.equal(c.verifyPublication(scope,done.record.id,done.record.result),true);assert.equal(c.observe(scope,done.record.id,'OBSERVE_WITHOUT_RETRY').observation,'matching-bytes');
});
test('scope, unsupported analysis and cancelled publication are denied',async t=>{
 const f=fixture(t),h=f.open();assert.throws(()=>h.prepareRead(other,{eventId:'r',file:'note.txt'}),/SCOPE_DENIED/);
 const p=await stages(h);assert.throws(()=>h.publish(other,approve(p.record)),/SCOPE_DENIED/);
 const v=h.prepareRead(scope,{eventId:'read',file:'note.txt'});assert.throws(()=>h.prepareAnalysis(scope,{readId:v.id,eventId:'bad',analysis:{kind:'shell'}}),/ANALYSIS_DENIED/);
 h.cancel(scope,'publication',p.record.id);assert.throws(()=>h.publish(scope,approve(p.record)),/PUBLICATION_INACTIVE/);assert.equal(existsSync(f.output),false);
});
test('default lock, root overlap, traversal, links and oversize input denied',t=>{
 const f=fixture(t),h=f.open();assert.throws(()=>openDocumentMission(f.db),/LOCKED/);
 assert.throws(()=>openDocumentMission(f.db,{...f.config,outputRoot:f.sourceRoot}),/ROOT_OVERLAP/);
 assert.throws(()=>h.prepareRead(scope,{eventId:'bad',file:'../note.txt'}),/FILE_/);
 writeFileSync(f.input,'x'.repeat(8193));assert.throws(()=>h.prepareRead(scope,{eventId:'big',file:'note.txt'}),/READ_DENIED/);
 rmSync(f.input);symlinkSync(f.output,f.input);assert.throws(()=>h.prepareRead(scope,{eventId:'link',file:'note.txt'}),/READ_DENIED/);
});
