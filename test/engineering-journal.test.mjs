import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {openEngineeringJournal} from '../src/engineering-journal.mjs';
import {createEngineeringPipeline} from '../src/engineering-pipeline.mjs';
const scope={actor:'operator',tenant:'local'};
const good=JSON.stringify({changes:[{path:'src/count.mjs',content:'export const count = 2;\n'}]});
const request=(eventId='mission')=>({eventId,projectId:'sample',revision:1,objective:'Update count',files:[{path:'src/count.mjs',content:'export const count = 1;\n'}],stages:[{id:'count',objective:'Update count',paths:['src/count.mjs'],dependsOn:[],assertions:[{id:'count',path:'src/count.mjs',kind:'contains',value:'count = 2'}]}]});
const approve=(r,verb)=>({id:r.id,reviewHash:r.review.reviewHash,confirmation:verb+' '+r.review.reviewHash});
function setup(t){
 const directory=realpathSync(mkdtempSync(join(tmpdir(),'engineering-journal-'))),handles=[];
 t.after(()=>{for(const j of handles)j.close();rmSync(directory,{recursive:true,force:true});});
 const open=()=>{const j=openEngineeringJournal({mode:'local-rehearsal',directory,scope});handles.push(j);return j;};
 return {directory,open};
}
function engine(j,adapter={generate:async()=>good}){return createEngineeringPipeline({mode:'local-rehearsal',scope,adapter,journal:j,clock:()=>1000});}
test('pending exact candidate survives restart but old approvals fail',async t=>{
 const {open}=setup(t);let j=open(),p=engine(j);
 let r=p.prepare(scope,request());r=p.start(scope,approve(r,'START'));r=await p.propose(scope,approve(r,'INFER'));
 const old=approve(r,'VALIDATE'),oldPlan=r.review.manifest.payload.releaseReview.manifest;
 j.close();j=open();p=engine(j,{generate:async()=>{throw Error('must not infer');}});
 r=p.inspect(scope,r.id);assert.equal(r.state,'awaiting_recovery');assert.throws(()=>p.validate(scope,old),/PIPELINE_RUN_INACTIVE/);
 r=p.recover(scope,approve(r,'RECOVER'));assert.equal(r.state,'awaiting_validation');
 assert.deepEqual(r.review.manifest.payload.releaseReview.manifest,oldPlan);assert.notEqual(r.review.reviewHash,old.reviewHash);
 r=p.validate(scope,approve(r,'VALIDATE'));assert.equal(r.state,'awaiting_final');
 r=p.finalize(scope,approve(r,'FINALIZE'));assert.equal(r.state,'completed',r.error);
 const receipt=r.result;j.close();j=open();p=engine(j);
 r=p.inspect(scope,r.id);assert.deepEqual(r.result,receipt);
 assert.equal(p.verify(scope,r.id,receipt),true);
 assert.equal(p.exportRelease(scope,{id:r.id,resultHash:receipt.resultHash,confirmation:'EXPORT '+receipt.resultHash}).package.packageHash,receipt.packageHash);
 assert.ok(p.journal(scope,r.id).some(e=>e.action==='begin:infer'&&e.approvalHash));
});
test('interrupted inference is not automatically replayed and consumes an attempt',async t=>{
 const {open}=setup(t);const a=open();let resolve,entered=false,calls=0;
 const p=engine(a,{generate:()=>{entered=true;return new Promise(r=>{resolve=r;});}});
 let r=p.prepare(scope,request());r=p.start(scope,approve(r,'START'));
 const work=p.propose(scope,approve(r,'INFER'));assert.equal(entered,true);
 const b=open(),q=engine(b,{generate:async()=>{calls++;return good;}});
 r=q.inspect(scope,r.id);assert.equal(r.state,'awaiting_recovery');assert.equal(calls,0);
 r=q.recover(scope,approve(r,'RECOVER'));assert.equal(r.attempt,2);assert.equal(r.history[0].diagnosis.kind,'interrupted_inference');assert.equal(calls,0);
 resolve(good);await assert.rejects(work,/PIPELINE_JOURNAL_STALE/);
 r=await q.propose(scope,approve(r,'INFER'));assert.equal(calls,1);assert.equal(r.state,'awaiting_validation');
});
test('last passing stage and final review survive restart without repeating inference',async t=>{
 const {open}=setup(t);let j=open(),p=engine(j);
 let r=p.prepare(scope,request());r=p.start(scope,approve(r,'START'));r=await p.propose(scope,approve(r,'INFER'));r=p.validate(scope,approve(r,'VALIDATE'));
 assert.equal(r.stageIndex,1);const passed=r.history[0].evidence.resultHash;
 j.close();j=open();p=engine(j,{generate:async()=>{throw Error('unexpected');}});
 r=p.inspect(scope,r.id);r=p.recover(scope,approve(r,'RECOVER'));
 assert.equal(r.state,'awaiting_final');assert.equal(r.history[0].evidence.resultHash,passed);
 r=p.finalize(scope,approve(r,'FINALIZE'));assert.equal(r.state,'completed',r.error);
});
test('unconsumed inference review rotates even at same clock and scope is enforced',t=>{
 const {open,directory}=setup(t);let j=open(),p=engine(j);
 let r=p.prepare(scope,request());r=p.start(scope,approve(r,'START'));const old=approve(r,'INFER');
 j.close();j=open();p=engine(j);r=p.inspect(scope,r.id);r=p.recover(scope,approve(r,'RECOVER'));
 assert.notEqual(r.review.reviewHash,old.reviewHash);assert.equal(r.attempt,1);
 assert.throws(()=>p.inspect({actor:'other',tenant:'local'},r.id),/PIPELINE_SCOPE_DENIED/);
 assert.throws(()=>openEngineeringJournal({mode:'local-rehearsal',directory,scope:{actor:'other',tenant:'local'}}),/PIPELINE_SCOPE_DENIED/);
});
test('tampered journal metadata fails closed before recovery',t=>{
 const {open,directory}=setup(t);const j=open(),p=engine(j);p.prepare(scope,request());j.close();
 const db=new DatabaseSync(join(directory,'engineering-missions.sqlite'));db.exec("UPDATE mission_journal SET action='end:infer'");db.close();
 const next=open();assert.throws(()=>engine(next),/PIPELINE_JOURNAL_CORRUPT/);
});
test('consumed approval intent is durable and cancellation remains terminal',t=>{
 const {open}=setup(t);let j=open(),p=engine(j);let r=p.prepare(scope,request());
 r=p.start(scope,approve(r,'START'));r=p.cancel(scope,r.id);j.close();j=open();p=engine(j);
 assert.equal(p.inspect(scope,r.id).state,'cancelled');assert.deepEqual(p.journal(scope,r.id).map(e=>e.action),['prepare','begin:start','end:start','begin:cancel','end:cancel']);
});

test('separate process exits after inference admission; reopen requires recovery without model calls',t=>{
 const {directory,open}=setup(t);
 const storeUrl=new URL('../src/engineering-journal.mjs',import.meta.url).href;
 const engineUrl=new URL('../src/engineering-pipeline.mjs',import.meta.url).href;
 const script=[
  'import {openEngineeringJournal} from '+JSON.stringify(storeUrl)+';',
  'import {createEngineeringPipeline} from '+JSON.stringify(engineUrl)+';',
  'const scope='+JSON.stringify(scope)+';',
  'const j=openEngineeringJournal({mode:"local-rehearsal",directory:process.argv[1],scope});',
  'const p=createEngineeringPipeline({mode:"local-rehearsal",scope,journal:j,adapter:{generate(){process.exit(23);}}});',
  'let r=p.prepare(scope,'+JSON.stringify(request('process-exit'))+');',
  'const a=(r,verb)=>({id:r.id,reviewHash:r.review.reviewHash,confirmation:verb+" "+r.review.reviewHash});',
  'r=p.start(scope,a(r,"START"));await p.propose(scope,a(r,"INFER"));'
 ].join('\n');
 const child=spawnSync(process.execPath,['--input-type=module','-e',script,directory],{encoding:'utf8',timeout:10000,maxBuffer:65536,env:{}});
 assert.equal(child.status,23,child.stderr);
 let calls=0;const j=open(),p=engine(j,{generate:async()=>{calls++;return good;}});
 const h=p.history(scope);assert.equal(h.length,1);
 let r=p.inspect(scope,h[0].id);assert.equal(r.state,'awaiting_recovery');assert.equal(calls,0);
 r=p.recover(scope,approve(r,'RECOVER'));assert.equal(r.state,'awaiting_inference');assert.equal(r.attempt,2);assert.equal(calls,0);
 assert.equal(r.history[0].diagnosis.kind,'interrupted_inference');
});
