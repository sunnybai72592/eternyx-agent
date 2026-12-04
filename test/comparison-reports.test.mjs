import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openComparisonReports,verifyComparisonReport} from '../src/comparison-reports.mjs';
const scope={actor:'owner',tenant:'local'},other={actor:'other',tenant:'local'};
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const root=mkdtempSync(join(tmpdir(),'eternyx-comparison-report-')),sourceRoot=join(root,'input'),outputRoot=join(root,'output'),db=join(root,'ledger.sqlite');
 mkdirSync(sourceRoot,{mode:0o700});mkdirSync(outputRoot,{mode:0o700});
 for(const [name,text] of [['a.txt','alpha beta alpha'],['b.txt','beta\nπ'],['c.txt','alpha beta alpha'],['d.txt','alpha']])writeFileSync(join(sourceRoot,name),text);
 const cfg={mode:'local-rehearsal',sourceRoot,outputRoot,scope,sourceFiles:['a.txt','b.txt','c.txt','d.txt'],outputFiles:['report.json','second.json'],...opts},stores=[];
 const open=()=>{const h=openComparisonReports(db,cfg);stores.push(h);return h;};
 t.after(()=>{for(const h of stores)h.close();rmSync(root,{recursive:true,force:true});});
 return {open,cfg,db,sourceRoot,outputRoot,output:join(outputRoot,'report.json')};
}
function reads(h,names=['a.txt','b.txt']){
 return names.map(file=>{const r=h.prepareRead(scope,{eventId:file.replace('.','-'),file}),v=h.read(scope,approval(r));assert.equal(v.state,'completed');return v.id;});
}
async function compared(h,names=['a.txt','b.txt'],query='alpha'){
 const r=h.prepareComparison(scope,{eventId:'comparison',readIds:reads(h,names),query}),v=await h.runComparison(scope,approval(r));assert.equal(v.state,'completed',v.error);return v;
}
const proposal=(v,eventId='publish',file='report.json')=>({comparisonId:v.id,eventId,file});
test('four real inputs and eight worker tasks produce one separately reviewed durable report',async t=>{
 const f=fixture(t),h=f.open(),v=await compared(h,['a.txt','b.txt','c.txt','d.txt']);
 const p=h.preparePublication(scope,proposal(v));assert.equal(p.report.comparisonResult.comparison.total.occurrences,5);
 assert.equal(p.report.comparisonResult.receipts.length,8);assert.equal(existsSync(f.output),false);
 assert.throws(()=>h.publish(scope,{...approval(p.record),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=h.publish(scope,approval(p.record));assert.equal(done.record.state,'completed');assert.deepEqual(JSON.parse(readFileSync(f.output,'utf8')),p.report);
 assert.equal(h.verifyPublication(scope,done.record.id,done.record.result),true);assert.throws(()=>h.publish(scope,approval(p.record)),/PUBLICATION_INACTIVE/);
 h.close();const b=f.open();assert.deepEqual(b.inspectPublication(scope,done.record.id),done);assert.equal(b.verifyPublication(scope,done.record.id,done.record.result),true);
 assert.equal(b.observe(scope,done.record.id,'OBSERVE_WITHOUT_RETRY').observation,'matching-bytes');
});
test('restart cannot publish pending review until exact source and comparison are freshly approved',async t=>{
 const f=fixture(t),a=f.open(),v=await compared(a),p=a.preparePublication(scope,proposal(v));a.close();
 const b=f.open();assert.throws(()=>b.publish(scope,approval(p.record)),/FRESH_EVIDENCE_REQUIRED/);
 const same=await compared(b),next=b.preparePublication(scope,proposal(same));assert.equal(next.record.id,p.record.id);assert.equal(next.record.reviewHash,p.record.reviewHash);
 assert.equal(b.publish(scope,approval(next.record)).record.state,'completed');
});
test('changed sources after restart conflict with original durable publication event',async t=>{
 const f=fixture(t),a=f.open(),v=await compared(a),p=a.preparePublication(scope,proposal(v));a.close();
 writeFileSync(join(f.sourceRoot,'a.txt'),'different');
 const b=f.open(),fresh=await compared(b);assert.throws(()=>b.preparePublication(scope,proposal(fresh)),/EVENT_CONFLICT/);
 assert.throws(()=>b.publish(scope,approval(p.record)),/FRESH_EVIDENCE_REQUIRED/);assert.equal(existsSync(f.output),false);
});
test('pending or failed comparison cannot authorize publication',async t=>{
 const f=fixture(t,{timeoutMs:1}),h=f.open(),r=h.prepareComparison(scope,{eventId:'comparison',readIds:reads(h),query:'alpha'});
 assert.throws(()=>h.preparePublication(scope,proposal(r)),/VERIFIED_COMPARISON_REQUIRED/);
 const failed=await h.runComparison(scope,approval(r));assert.equal(failed.state,'failed');assert.throws(()=>h.preparePublication(scope,proposal(failed)),/VERIFIED_COMPARISON_REQUIRED/);assert.equal(existsSync(f.output),false);
});
test('scope, cancellation, revocation and no-overwrite boundary',async t=>{
 const f=fixture(t),h=f.open(),v=await compared(h);
 assert.throws(()=>h.preparePublication(other,proposal(v)),/SCOPE_DENIED/);
 const p=h.preparePublication(scope,proposal(v));h.cancelPublication(scope,p.record.id);assert.throws(()=>h.publish(scope,approval(p.record)),/PUBLICATION_INACTIVE/);
 const q=h.preparePublication(scope,proposal(v,'second','second.json'));h.revokeOutput(scope,'second.json');assert.throws(()=>h.publish(scope,approval(q.record)),/PUBLICATION_INACTIVE/);
 const r=h.preparePublication(scope,proposal(v,'third'));writeFileSync(f.output,'preserve');
 const result=h.publish(scope,approval(r.record));assert.notEqual(result.record.state,'completed');assert.equal(readFileSync(f.output,'utf8'),'preserve');
});
test('forged aggregate rejected on historical read despite consistent rewritten hashes',async t=>{
 const f=fixture(t),h=f.open(),v=await compared(h),p=h.preparePublication(scope,proposal(v));h.close();
 const m=structuredClone(p.record.manifest),r=JSON.parse(m.content),digest=x=>createHash('sha256').update(x).digest('hex');
 r.comparisonResult.comparison.total.occurrences=999;
 const {resultHash,...body}=r.comparisonResult;r.comparisonResult.resultHash=digest(JSON.stringify(body));
 assert.equal(verifyComparisonReport(r,scope),false);
 m.content=JSON.stringify(r)+'\n';m.bytes=Buffer.byteLength(m.content);m.sha256=digest(m.content);
 const db=new DatabaseSync(f.db);db.prepare('UPDATE artifact_runs SET manifest=?,review_hash=? WHERE id=?').run(JSON.stringify(m),digest(JSON.stringify(m)),p.record.id);db.close();
 const b=f.open();assert.throws(()=>b.inspectPublication(scope,p.record.id),/EVIDENCE_DENIED/);
});
test('oversized serialized evidence is rejected before durable publication preparation',async t=>{
 const f=fixture(t),h=f.open();
 for(const name of ['a.txt','b.txt','c.txt','d.txt'])writeFileSync(join(f.sourceRoot,name),'\u0001'.repeat(4096));
 const v=await compared(h,['a.txt','b.txt','c.txt','d.txt']);
 assert.throws(()=>h.preparePublication(scope,proposal(v)),/SIZE_LIMIT/);assert.equal(existsSync(f.output),false);
});
test('default lock, disjoint roots and JSON-only allowlist',t=>{
 const f=fixture(t);assert.throws(()=>openComparisonReports(f.db),/LOCKED/);
 assert.throws(()=>openComparisonReports(f.db,{...f.cfg,outputRoot:f.sourceRoot}),/ROOT_OVERLAP/);
 assert.throws(()=>openComparisonReports(join(f.sourceRoot,'db.sqlite'),f.cfg),/ROOT_OVERLAP/);
 assert.throws(()=>openComparisonReports(f.db,{...f.cfg,outputFiles:['script.sh']}),/INVALID_CONFIG/);
});
