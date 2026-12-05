import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createStagingWorker} from '../staging/worker.mjs';
import {verifyHostedReceipt} from '../src/hosted-receipt-verifier.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const task=(id,tool,input,dependsOn=[])=>({id,tool,input,dependsOn});
const id='baea44de-405a-4ef8-bc5b-fc9b5752fc0d';
function fixture(kind,graph,outputs){
 const manifest={schema:'eternyx-stage-'+kind+'-v1',id,ownerBinding:'a'.repeat(64),expiresAt:1_800_000_000_000,graph};
 const reviewHash=hash(manifest);
 const tasks=graph.tasks.map((t,i)=>{
  const input=i===1?{...t.input,dependency:hash(outputs[0])}:t.input;
  return {id:t.id,state:'verified',receipt:{tool:t.tool,inputHash:hash(input),output:outputs[i],outputHash:hash(outputs[i])}};
 });
 const core={schema:'eternyx-stage-'+kind+'-result-v1',jobId:id,reviewHash,tasks,externalActions:false};
 return {id,state:'completed',manifest,reviewHash,result:{...core,resultHash:hash(core)}};
}
const totals=()=>fixture('totals',{objective:'Reconcile a list of numbers against an expected total',tasks:[
 task('total','math.sum',{values:[120,-35,40]}),task('reconcile','math.compare-total',{expected:130},['total'])
]},[{sum:125},{actual:125,expected:130,difference:-5,matches:false}]);
const text=()=>fixture('text',{objective:'Analyze synthetic text and verify its expected word count',tasks:[
 task('stats','text.stats',{text:'alpha beta\r\ngamma\t'}),task('check-words','text.compare-words',{expectedWords:3},['stats'])
]},[{characters:18,words:3,lines:2},{actual:3,expected:3,difference:0,matches:true}]);

test('portable verifier accepts a real main-branch Worker receipt with SQLite persistence',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(readFileSync(new URL('../staging/001-sample-jobs.sql',import.meta.url),'utf8'));
 const host='eternyx-agent-private-staging.example.workers.dev',origin='https://'+host,aud='0'.repeat(64);
 const now=Date.now(),worker=createStagingWorker({clock:()=>now});
 const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'fixture@example.com',
  STAGING_PHASE:'active',STAGING_EXPIRES_AT:String(now+3_600_000),STAGE_DB:{prepare(sql){return {bind(...args){
   const stmt=db.prepare(sql);return {async first(){return stmt.get(...args)??null;},async all(){return {results:stmt.all(...args)};},
    async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};
  }};}}};
 const ctx={access:{aud,getIdentity:async()=>({user_uuid:id,email:'fixture@example.com'})}};
 const req=(action,body)=>worker.fetch(new Request(origin+'/api/'+action,{method:'POST',headers:{
  'Content-Type':'application/json',origin,'X-Eternyx-Staging':'1'},body:JSON.stringify(body)}),env,ctx);
 const prepared=await req('prepare',{});assert.equal(prepared.status,201);
 const job=await prepared.json();
 assert.equal((await req('approve',{id:job.id,reviewHash:job.reviewHash,confirmation:job.approvalCommand})).status,200);
 await worker.scheduled({cron:'* * * * *'},env);
 env.STAGING_PHASE='evidence';delete env.STAGING_EXPIRES_AT;
 const inspected=await req('inspect',{id:job.id});assert.equal(inspected.status,200);
 const receipt=await inspected.json();
 assert.deepEqual(verifyHostedReceipt(receipt),{consistent:true,missionType:'sample',taskCount:2,resultHash:receipt.result.resultHash,assurance:'internal-consistency-only',authenticityVerified:false,executionProven:false});
});

test('portable verifier accepts totals and text protocol fixtures, including CRLF',()=>{
 assert.equal(verifyHostedReceipt(totals()).missionType,'totals');
 assert.equal(verifyHostedReceipt(text()).missionType,'text');
});

test('rejects incomplete, changed, extra, reordered, forged-output and malformed receipts',()=>{
 for(const change of [
  j=>j.state='approved',j=>j.approvalCommand='APPROVE',j=>j.result=null,j=>j.manifest.ownerBinding='b'.repeat(64),
  j=>j.manifest.graph.tasks.reverse(),j=>j.result.tasks.reverse(),j=>j.result.externalActions=true,
  j=>j.manifest.graph.tasks[0].input.values.push(1),j=>j.result.tasks[1].receipt.inputHash='0'.repeat(64),
  j=>j.result.tasks[0].receipt.output.sum=999,j=>j.result.extra=true,
  j=>{j.result.tasks[0].receipt.output.sum=999;j.result.tasks[0].receipt.outputHash=hash({sum:999});const {resultHash,...core}=j.result;j.result.resultHash=hash(core);}
 ]){const j=totals();change(j);assert.throws(()=>verifyHostedReceipt(j),/INVALID_HOSTED_RECEIPT/);}
 for(const v of [null,[],{},'receipt'])assert.throws(()=>verifyHostedReceipt(v),/INVALID_HOSTED_RECEIPT/);
 const invalid=fixture('totals',{objective:'Reconcile a list of numbers against an expected total',tasks:[
  task('total','math.sum',{values:[1_000_001]}),task('reconcile','math.compare-total',{expected:1_000_001},['total'])
 ]},[{sum:1_000_001},{actual:1_000_001,expected:1_000_001,difference:0,matches:true}]);
 assert.throws(()=>verifyHostedReceipt(invalid),/INVALID_HOSTED_RECEIPT/);
});

test('CLI emits a limited summary and denies oversized or malformed files',t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-receipt-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'receipt.json'),cli=new URL('../src/hosted-receipt-cli.mjs',import.meta.url);
 const run=()=>spawnSync(process.execPath,[cli.pathname,file],{encoding:'utf8'});
 writeFileSync(file,JSON.stringify(text()));
 let r=run();assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).authenticityVerified,false);assert.ok(!r.stdout.includes('alpha'));
 for(const bad of ['{','x'.repeat(65537)]){writeFileSync(file,bad);r=run();assert.equal(r.status,1);assert.equal(r.stdout,'');}
});
