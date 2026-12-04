import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,lstatSync,symlinkSync,renameSync,chmodSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createArtifactRuntime} from '../src/artifact-runtime.mjs';
const scope={actor:'owner',tenant:'local'};
const req=(eventId='one',file='report.md',content='\uFEFF# Report π\r\n')=>({eventId,file,content});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,options={}){
 const parent=mkdtempSync(join(tmpdir(),'eternyx-artifact-')),root=join(parent,'output');mkdirSync(root,{mode:0o700});
 const runtime=createArtifactRuntime({mode:'local-rehearsal',root,scope,allowedFiles:['report.md','data.json'],...options});
 t.after(()=>{runtime.close();rmSync(parent,{recursive:true,force:true});});return {runtime,root,parent};
}
test('exact review creates real bytes only after approval; verifies receipt and private mode',t=>{
 const {runtime:r,root}=fixture(t),review=r.prepare(req());
 assert.deepEqual(readdirSync(root),[]);assert.throws(()=>r.execute({...approval(review),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approval(review));assert.equal(done.state,'completed');assert.equal(readFileSync(join(root,'report.md'),'utf8'),req().content);
 assert.deepEqual(readdirSync(root),['report.md']);assert.equal(lstatSync(join(root,'report.md')).mode&0o077,0);assert.equal(lstatSync(join(root,'report.md')).nlink,1);
 assert.equal(r.verifyReceipt(done.id,done.result),true);assert.deepEqual(r.prepare(req()),done);assert.throws(()=>r.execute(approval(review)),/RUN_INACTIVE/);
 assert.throws(()=>r.prepare(req('one','report.md','different')),/EVENT_CONFLICT/);
});
test('existing destination and destination created after review are never overwritten',t=>{
 const {runtime:r,root}=fixture(t);writeFileSync(join(root,'report.md'),'preserve');
 assert.throws(()=>r.prepare(req()),/ARTIFACT_EXISTS/);
 const review=r.prepare(req('two','data.json','{}'));writeFileSync(join(root,'data.json'),'other writer');
 const done=r.execute(approval(review));assert.equal(done.state,'failed');assert.equal(done.error,'ARTIFACT_EXISTS');assert.equal(done.result,null);
 assert.equal(readFileSync(join(root,'data.json'),'utf8'),'other writer');assert.equal(readFileSync(join(root,'report.md'),'utf8'),'preserve');
 assert.deepEqual(readdirSync(root).sort(),['data.json','report.md']);
});
test('symlinks including dangling targets and directories cannot become output destinations',t=>{
 const {runtime:r,root,parent}=fixture(t),outside=join(parent,'outside');writeFileSync(outside,'keep');
 symlinkSync(outside,join(root,'report.md'));assert.throws(()=>r.prepare(req()),/ARTIFACT_EXISTS/);
 rmSync(join(root,'report.md'));symlinkSync(join(parent,'missing'),join(root,'report.md'));assert.throws(()=>r.prepare(req()),/ARTIFACT_EXISTS/);
 rmSync(join(root,'report.md'));const review=r.prepare(req());mkdirSync(join(root,'report.md'));
 assert.equal(r.execute(approval(review)).state,'failed');assert.equal(readFileSync(outside,'utf8'),'keep');assert.equal(existsSync(join(parent,'missing')),false);
});
test('root replacement or loss of private permissions denies publication',t=>{
 const {runtime:r,root,parent}=fixture(t),a=r.prepare(req()),b=r.prepare(req('two','data.json','{}'));
 chmodSync(root,0o755);assert.equal(r.execute(approval(a)).state,'failed');chmodSync(root,0o700);
 renameSync(root,join(parent,'original'));mkdirSync(root,{mode:0o700});assert.equal(r.execute(approval(b)).state,'failed');assert.deepEqual(readdirSync(root),[]);
});
test('locked by default; invalid names, extensions, input sizes and encoding denied',t=>{
 const {runtime:r}=fixture(t,{maxBytes:32});assert.throws(()=>createArtifactRuntime(),/LOCKED/);
 for(const f of ['../report.md','/tmp/report.md','hidden.txt','script.sh','a/b.md','a\\b.md','.hidden.md'])assert.throws(()=>r.prepare(req('one',f,'x')),/ARTIFACT_/);
 for(const content of ['x'.repeat(33),'a\0b','\ud800','🙂'.repeat(9)])assert.throws(()=>r.prepare(req('one','report.md',content)),/INVALID_ARTIFACT_REQUEST/);
 const a=r.prepare(req('one','report.md',''));assert.equal(r.execute(approval(a)).result.bytes,0);
});
test('cancellation, expiry, revocation and capacity fail closed',t=>{
 let clock=100;const {runtime:r,root}=fixture(t,{clock:()=>clock,maxRuns:3});const a=r.prepare(req());r.cancel(a.id);assert.throws(()=>r.execute(approval(a)),/RUN_INACTIVE/);
 const b=r.prepare(req('two'));clock+=300000;assert.equal(r.inspect(b.id).state,'expired');assert.throws(()=>r.execute(approval(b)),/RUN_INACTIVE/);
 const c=r.prepare(req('three','data.json','{}'));r.revoke('data.json');assert.equal(r.inspect(c.id).state,'revoked');assert.throws(()=>r.execute(approval(c)),/RUN_INACTIVE/);
 assert.throws(()=>r.prepare(req('four')),/CAPACITY/);assert.deepEqual(readdirSync(root),[]);r.close();assert.throws(()=>r.prepare(req()),/CLOSED/);
});
test('detached manifests and forged receipt digests cannot alter approved content',t=>{
 const {runtime:r,root}=fixture(t),q=req(),review=r.prepare(q);q.content='tamper';review.manifest.content='tamper';
 const done=r.execute(approval(review));assert.equal(readFileSync(join(root,'report.md'),'utf8'),req().content);
 const {resultHash,...body}=done.result;body.sha256=createHash('sha256').update('forged').digest('hex');
 assert.equal(r.verifyReceipt(done.id,{...body,resultHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')}),false);
});
test('two runtimes with independently approved same destination cannot replace each other',t=>{
 const {runtime:r,root}=fixture(t),other=createArtifactRuntime({mode:'local-rehearsal',root,scope,allowedFiles:['report.md']});t.after(()=>other.close());
 const a=r.prepare(req()),b=other.prepare(req('other','report.md','different'));
 assert.equal(r.execute(approval(a)).state,'completed');assert.equal(other.execute(approval(b)).state,'failed');assert.equal(readFileSync(join(root,'report.md'),'utf8'),req().content);
 assert.deepEqual(readdirSync(root),['report.md']);
});
