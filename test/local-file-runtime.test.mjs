import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,symlinkSync,linkSync,renameSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createLocalFileRuntime} from '../src/local-file-runtime.mjs';
const scope={actor:'owner',tenant:'local'};
function fixture(t,options={}){
 const parent=mkdtempSync(join(tmpdir(),'eternyx-file-')),root=join(parent,'input');
 mkdirSync(root);writeFileSync(join(root,'note.txt'),'\uFEFFhello π\r\n');
 writeFileSync(join(root,'other.txt'),'second');
 const runtime=createLocalFileRuntime({mode:'local-rehearsal',root,scope,allowedFiles:['note.txt','other.txt'],...options});
 t.after(()=>{runtime.close();rmSync(parent,{recursive:true,force:true});});return {runtime,root,parent};
}
const req=(eventId='one',file='note.txt')=>({eventId,file});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('actual UTF-8 file read preserves BOM, Unicode and CRLF; exact review and verified receipt',t=>{
 const {runtime:r,root}=fixture(t),review=r.prepare(req());
 assert.equal(review.result,null);assert.equal(JSON.stringify(review).includes('hello'),false);
 assert.throws(()=>r.execute({...approve(review),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=r.execute(approve(review)),original=readFileSync(join(root,'note.txt'));
 assert.equal(done.state,'completed');assert.equal(done.result.content,original.toString('utf8'));assert.equal(done.result.bytes,original.length);assert.equal(r.verifyReceipt(done.id,done.result),true);
 assert.deepEqual(r.prepare(req()),done);assert.throws(()=>r.execute(approve(review)),/RUN_INACTIVE/);
 assert.throws(()=>r.prepare(req('one','other.txt')),/EVENT_CONFLICT/);
 assert.deepEqual(readFileSync(join(root,'note.txt')),original);
});
test('default locked and explicit allowlist deny traversal, unknown names and extra arguments',t=>{
 const {runtime:r}=fixture(t);
 assert.throws(()=>createLocalFileRuntime(),/LOCKED/);
 for(const name of ['../note.txt','/etc/passwd','sub/note.txt','sub\\note.txt','.hidden','unknown.txt'])assert.throws(()=>r.prepare(req('one',name)),/FILE_/);
 assert.throws(()=>r.prepare({...req(),root:'/tmp'}),/INVALID_FILE_REQUEST/);
});
test('symlink, hardlink and directory rejected even when explicitly listed',t=>{
 const {runtime:r,root,parent}=fixture(t);
 const outside=join(parent,'outside');writeFileSync(outside,'outside');
 rmSync(join(root,'note.txt'));symlinkSync(outside,join(root,'note.txt'));assert.throws(()=>r.prepare(req()),/READ_DENIED/);
 rmSync(join(root,'note.txt'));linkSync(outside,join(root,'note.txt'));assert.throws(()=>r.prepare(req()),/READ_DENIED/);
 rmSync(join(root,'note.txt'));mkdirSync(join(root,'note.txt'));assert.throws(()=>r.prepare(req()),/READ_DENIED/);
});
test('content changes after review fail closed and consume approval',t=>{
 const {runtime:r,root}=fixture(t),review=r.prepare(req());writeFileSync(join(root,'note.txt'),'changed');
 const failed=r.execute(approve(review));assert.equal(failed.state,'failed');assert.equal(failed.error,'FILE_CHANGED');assert.equal(failed.result,null);
 assert.throws(()=>r.execute(approve(review)),/RUN_INACTIVE/);
 const next=r.prepare(req('new'));assert.equal(r.execute(approve(next)).result.content,'changed');
});
test('file replaced by symlink or directory root replaced after review denies execution',t=>{
 const {runtime:r,root,parent}=fixture(t),a=r.prepare(req()),b=r.prepare(req('two','other.txt'));
 rmSync(join(root,'note.txt'));symlinkSync(join(root,'other.txt'),join(root,'note.txt'));assert.equal(r.execute(approve(a)).state,'failed');
 renameSync(root,join(parent,'old'));mkdirSync(root);writeFileSync(join(root,'other.txt'),'second');assert.equal(r.execute(approve(b)).state,'failed');
});
test('oversize, invalid UTF-8 and NUL rejected; empty file accepted',t=>{
 const {runtime:r,root}=fixture(t,{maxBytes:32});const p=join(root,'note.txt');
 for(const data of [Buffer.alloc(33,65),Buffer.from([0xff]),Buffer.from([0])]){writeFileSync(p,data);assert.throws(()=>r.prepare(req()),/READ_DENIED/);}
 writeFileSync(p,'');const a=r.prepare(req());assert.equal(r.execute(approve(a)).result.content,'');
});
test('expiry, cancellation, revocation and retention prevent unauthorized dispatch',t=>{
 let time=100;const {runtime:r}=fixture(t,{clock:()=>time,maxRuns:3});
 const a=r.prepare(req());r.cancel(a.id);assert.throws(()=>r.execute(approve(a)),/RUN_INACTIVE/);
 const b=r.prepare(req('two'));time+=300000;assert.equal(r.inspect(b.id).state,'expired');
 const c=r.prepare(req('three','other.txt'));r.revoke('other.txt');assert.equal(r.inspect(c.id).state,'revoked');assert.throws(()=>r.execute(approve(c)),/RUN_INACTIVE/);
 assert.throws(()=>r.prepare(req('four')),/CAPACITY/);r.close();assert.throws(()=>r.prepare(req()),/CLOSED/);
});
test('altered receipt with recomputed digest cannot substitute different content',t=>{
 const {runtime:r}=fixture(t),review=r.prepare(req()),done=r.execute(approve(review));
 const {resultHash,...body}=done.result;body.content='forged';body.bytes=6;body.sha256=createHash('sha256').update('forged').digest('hex');
 const forged={...body,resultHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
 assert.equal(r.verifyReceipt(done.id,forged),false);assert.equal(r.verifyReceipt(done.id,done.result),true);
});
