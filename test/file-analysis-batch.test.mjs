import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {runFileAnalysisOperator} from '../src/file-analysis-operator.mjs';
import {validateFileBatchReferences,reconcileFileAnalysisBatch} from '../src/file-analysis-batch.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cli=fileURLToPath(new URL('../src/file-analysis-batch-cli.mjs',import.meta.url));
const supported=process.platform!=='win32'&&typeof process.getuid==='function';
async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'file-batch-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 writeFileSync(join(root,'source.txt'),'synthetic confidential alpha beta');
 const receipts=[],refs=[],paths=[];
 for(const eventId of ['first','second']){
  const destination=join(root,eventId+'.json');
  const done=await runFileAnalysisOperator({mode:'local-rehearsal',root,request:{eventId,sources:[{file:'source.txt',operation:'text-profile',query:null}]},destination,review:(_,__,command)=>command});
  assert.equal(done.state,'completed');assert.equal(done.export.exported,true);
  receipts.push(JSON.parse(readFileSync(destination,'utf8')));refs.push({eventId,reviewHash:done.summary.reviewHash});paths.push(destination);
 }
 const refFile=join(root,'references.json');writeFileSync(refFile,JSON.stringify(refs));
 return {root,receipts,refs,paths,refFile};
}
test('1: bounded unique independent references and canonical ordering',()=>{
 const a={eventId:'a',reviewHash:'a'.repeat(64)},b={eventId:'b',reviewHash:'b'.repeat(64)};
 assert.deepEqual(validateFileBatchReferences([b,a]),[a,b]);
 for(const r of [[],Array(9).fill(a),[a,a],[a,{...b,reviewHash:a.reviewHash}],[{...a,extra:true}],[{...a,reviewHash:'bad'}]])assert.throws(()=>validateFileBatchReferences(r),/FILE_BATCH_/);
 assert.throws(()=>reconcileFileAnalysisBatch([a],Array(13).fill(null)),/SUBMISSION_LIMIT/);
});
test('2–3: actual verified worker receipts and order-stable batch fingerprint',{skip:!supported},async t=>{
 const {refs,receipts}=await fixture(t);
 const r=reconcileFileAnalysisBatch(refs,receipts);
 assert.equal(r.state,'complete');assert.equal(r.counts.verified,2);assert.deepEqual(r.records.map(x=>x.state),['verified','verified']);
 assert.deepEqual(reconcileFileAnalysisBatch([...refs].reverse(),[...receipts].reverse()),r);
 const {reportHash,...body}=r;assert.equal(reportHash,hash(body));
});
test('4: missing and duplicate submissions never count as complete',{skip:!supported},async t=>{
 const {refs,receipts}=await fixture(t);
 const r=reconcileFileAnalysisBatch(refs,[receipts[0],receipts[0]]);
 assert.equal(r.state,'incomplete');assert.equal(r.counts.duplicate,1);assert.equal(r.counts.missing,1);
 assert.deepEqual(r.records.map(x=>x.state),['duplicate','missing']);assert.equal(r.records[0].resultHash,null);
});
test('5: semantically forged receipt with recomputed digest is isolated',{skip:!supported},async t=>{
 const {refs,receipts}=await fixture(t),fake=structuredClone(receipts[0]);
 fake.result.sourceReceipts[0].content='forged';const {resultHash,...body}=fake.result;fake.result.resultHash=hash(body);
 const r=reconcileFileAnalysisBatch(refs,[fake,receipts[1]]);
 assert.equal(r.state,'incomplete');assert.equal(r.counts.invalidSubmissions,1);assert.equal(r.counts.verified,1);
 assert.deepEqual(r.records.map(x=>x.state),['invalid','verified']);
});
test('6: wrong external review anchor is denied even for otherwise valid receipt',{skip:!supported},async t=>{
 const {refs,receipts}=await fixture(t);
 const r=reconcileFileAnalysisBatch([{...refs[0],reviewHash:'0'.repeat(64)},refs[1]],receipts);
 assert.equal(r.records[0].state,'invalid');assert.equal(r.records[1].state,'verified');
});
test('7–8: unexpected, malformed and unreadable inputs distinguished; no raw evidence in report',{skip:!supported},async t=>{
 const {refs,receipts}=await fixture(t);
 const r=reconcileFileAnalysisBatch([refs[0]],[receipts[0],receipts[1],null,{untrusted:'secret'}]);
 assert.equal(r.state,'incomplete');assert.equal(r.counts.verified,1);assert.equal(r.counts.unexpected,1);assert.equal(r.counts.unreadable,1);assert.equal(r.counts.unrecognized,1);
 const serialized=JSON.stringify(r);
 for(const s of ['synthetic confidential','source.txt','sourceReceipts','secret','metrics'])assert.equal(serialized.includes(s),false);
 assert.equal(r.executionAuthorized,false);assert.equal(r.currentFreshnessVerified,false);
});
test('9–10: real offline CLI bounded reads, symlink rejection and distinct exit outcomes',{skip:!supported},async t=>{
 const {root,refs,paths,refFile}=await fixture(t),exec=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:15000});
 rmSync(join(root,'source.txt'));
 const good=exec(refFile,...paths);assert.equal(good.status,0,good.stderr);assert.equal(JSON.parse(good.stdout).state,'complete');
 const alias=join(root,'alias');symlinkSync(paths[1],alias);
 const bad=join(root,'bad.json');writeFileSync(bad,'x'.repeat(2*1024*1024+1));
 const mixed=exec(refFile,paths[0],alias,bad);assert.equal(mixed.status,2,mixed.stderr);
 const r=JSON.parse(mixed.stdout);assert.equal(r.counts.verified,1);assert.equal(r.counts.unreadable,2);
 writeFileSync(refFile,JSON.stringify([refs[0],refs[0]]));const denied=exec(refFile,...paths);assert.equal(denied.status,1);assert.equal(JSON.parse(denied.stderr).state,'failed');
 assert.equal(exec('--help').status,0);
});
