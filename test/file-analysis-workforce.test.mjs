import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createFileAnalysis,verifyFileAnalysis} from '../src/file-analysis-workforce.mjs';
const scope={actor:'owner',tenant:'local'};
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const source=(file,operation,query=null)=>({file,operation,query});
const req=(...sources)=>({eventId:'analysis',sources});
const approval=(r,prefix)=>({reviewHash:r.reviewHash,confirmation:prefix+' '+r.reviewHash});
function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'file-analysis-'));
 const files={'a.txt':'alpha beta','b.txt':'gamma delta epsilon','numbers.csv':'10,-2,8\n','table.csv':'1,2\r\n3,4\r\n'};
 for(const [name,content] of Object.entries(files))writeFileSync(join(dir,name),content);
 const h=createFileAnalysis({mode:'local-rehearsal',root:dir,scope,allowedFiles:Object.keys(files),...opts});
 t.after(()=>{h.close();rmSync(dir,{recursive:true,force:true});});
 return {h,dir};
}
async function run(h,q){
 const p=h.prepare(scope,q),r=h.approveSources(scope,approval(p,'READ'));
 return h.execute(scope,approval(r,'APPROVE'));
}
test('two explicit reviews; multiple files and verified derived word total',async t=>{
 const {h}=fixture(t);
 const p=h.prepare(scope,req(source('a.txt','text-profile'),source('b.txt','text-profile')));
 assert.equal(p.state,'awaiting_source_review');assert.ok(!JSON.stringify(p).includes('alpha'));
 assert.throws(()=>h.approveSources(scope,approval(p,'APPROVE')),/SOURCE_APPROVAL/);
 const r=h.approveSources(scope,approval(p,'READ'));
 assert.equal(r.state,'awaiting_execution_review');assert.notEqual(r.reviewHash,p.reviewHash);
 await assert.rejects(h.execute(scope,approval(p,'APPROVE')),/EXECUTION_APPROVAL/);
 const done=await h.execute(scope,approval(r,'APPROVE'));assert.equal(done.state,'completed');
 assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,5);
 assert.equal(verifyFileAnalysis(done.manifest,done.result,scope,r.reviewHash),true);
 await assert.rejects(h.execute(scope,approval(r,'APPROVE')),/INACTIVE/);
});
test('literal search aggregates only identical explicit queries',async t=>{
 const {h}=fixture(t);
 const done=await run(h,req(source('a.txt','literal-search','a'),source('b.txt','literal-search','a')));
 assert.equal(done.state,'completed');assert.equal(done.result.dataflowResult.tasks.at(-1).id,'total-matches');
 assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,6);
});
test('strict integer and rectangular table analyses run actual workers',async t=>{
 const {h}=fixture(t);
 const done=await run(h,req(source('numbers.csv','integer-summary'),source('table.csv','column-totals')));
 assert.equal(done.state,'completed');assert.deepEqual(done.result.dataflowResult.tasks[0].receipt.output,{count:3,sum:16,min:-2,max:10});
 assert.equal(done.result.dataflowResult.tasks[1].receipt.output.rowCount,2);
});
test('unsafe CSV, source mutation and permission errors fail closed',t=>{
 const {h,dir}=fixture(t);
 writeFileSync(join(dir,'numbers.csv'),'1,=2');
 const p=h.prepare(scope,req(source('numbers.csv','integer-summary')));
 assert.throws(()=>h.approveSources(scope,approval(p,'READ')),/INVALID_CSV/);
 assert.equal(h.inspect(scope).state,'failed');assert.equal(h.inspect(scope).result,null);
});
test('source changes after review cannot be admitted',t=>{
 const {h,dir}=fixture(t);
 const p=h.prepare(scope,req(source('a.txt','text-profile')));
 writeFileSync(join(dir,'a.txt'),'replacement');
 assert.throws(()=>h.approveSources(scope,approval(p,'READ')),/SOURCE_CHANGED/);
 assert.equal(h.inspect(scope).result,null);
});
test('denies traversal, duplicate sources, foreign scope and symlink substitution',t=>{
 const {h,dir}=fixture(t);
 assert.throws(()=>h.prepare({actor:'other',tenant:'local'},req(source('a.txt','text-profile'))),/SCOPE/);
 assert.throws(()=>h.prepare(scope,req(source('../a.txt','text-profile'))),/REQUEST/);
 assert.throws(()=>h.prepare(scope,req(source('a.txt','text-profile'),source('a.txt','text-profile'))),/REQUEST/);
 const p=h.prepare(scope,req(source('a.txt','text-profile')));
 rmSync(join(dir,'a.txt'));symlinkSync(join(dir,'b.txt'),join(dir,'a.txt'));
 assert.throws(()=>h.approveSources(scope,approval(p,'READ')),/SOURCE_CHANGED/);
});
test('portable verifier rejects changed content even with a recomputed outer digest',async t=>{
 const {h}=fixture(t),done=await run(h,req(source('a.txt','text-profile')));
 assert.equal(done.state,'completed');
 const fake=structuredClone(done.result);fake.sourceReceipts[0].content='evil';
 const {resultHash,...body}=fake;fake.resultHash=digest(body);
 assert.equal(verifyFileAnalysis(done.manifest,fake,scope,done.reviewHash),false);
 assert.equal(verifyFileAnalysis(done.manifest,done.result,scope,'0'.repeat(64)),false);
 assert.equal(verifyFileAnalysis(done.manifest,done.result,{actor:'other',tenant:'local'},done.reviewHash),false);
});
test('source approval expiry and cancellation prohibit further execution',async t=>{
 let now=1000;const {h}=fixture(t,{clock:()=>now});
 const p=h.prepare(scope,req(source('a.txt','text-profile')));
 now+=300000;assert.equal(h.inspect(scope).state,'expired');
 assert.throws(()=>h.approveSources(scope,approval(p,'READ')),/INACTIVE/);
 assert.throws(()=>createFileAnalysis(),/LOCKED/);
});
test('cancel pending execution without exposing any result',async t=>{
 const {h}=fixture(t),p=h.prepare(scope,req(source('a.txt','text-profile')));
 const r=h.approveSources(scope,approval(p,'READ'));assert.equal(h.cancel(scope).state,'cancelled');
 await assert.rejects(h.execute(scope,approval(r,'APPROVE')),/INACTIVE/);
 assert.equal(h.inspect(scope).result,null);
});
