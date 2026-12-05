import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStagingWorker} from '../staging/worker.mjs';
import {verifyStagingReceipt} from './staging-receipt.mjs';

const host='eternyx-agent-private-staging.rehearsal.workers.dev';
const origin='https://'+host,aud='9'.repeat(64);
const actor=(user_uuid,email)=>({access:{aud,getIdentity:async()=>({user_uuid,email})}});
const owner=actor('10000000-0000-4000-8000-000000000001','owner@example.com');
const neighbor=actor('10000000-0000-4000-8000-000000000002','tester@example.com');
const cron={cron:'* * * * *'};
const stage=new URL('../staging/',import.meta.url);
const command=job=>({id:job.id,reviewHash:job.reviewHash,confirmation:job.approvalCommand});

function binding(db){
 return {prepare(sql){return {bind(...params){
  const statement=db.prepare(sql);
  return {first:async()=>statement.get(...params)??null,all:async()=>({results:statement.all(...params)}),
   run:async()=>({meta:{changes:Number(statement.run(...params).changes)}})};
 }};}};
}

export async function runHostedStagingRehearsal(){
 const checks=[];
 let dir,db;
 async function step(id,work){
  try{await work();checks.push({id,passed:true});}
  catch{checks.push({id,passed:false});throw Error('REHEARSAL_CHECK_FAILED');}
 }
 try{
  dir=mkdtempSync(join(tmpdir(),'eternyx-stage-rehearsal-'));
  const file=join(dir,'synthetic.sqlite'), now=Date.UTC(2026,0,1);
  db=new DatabaseSync(file);
  const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'owner@example.com,tester@example.com',
   STAGING_PHASE:'admission',STAGE_DB:binding(db)};
  const worker=()=>createStagingWorker({clock:()=>now});
  const call=(name,data={},ctx=owner)=>worker().fetch(new Request(origin+'/api/'+name,{
   method:'POST',headers:{'Content-Type':'application/json',origin,'X-Eternyx-Staging':'1'},body:JSON.stringify(data)
  }),env,ctx);
  const value=async(name,data,code=200,ctx=owner)=>{
   const response=await call(name,data,ctx);
   assert.equal(response.status,code);return response.json();
  };
  const activate=()=>{env.STAGING_PHASE='active';env.STAGING_EXPIRES_AT=String(now+1_800_000);};
  const lock=()=>{env.STAGING_PHASE='admission';delete env.STAGING_EXPIRES_AT;};
  const count=()=>db.prepare('SELECT count(*) AS total FROM agent_stage_jobs').get().total;
  const changes=()=>db.prepare('SELECT total_changes() AS writes').get().writes;
  const apply=name=>db.exec(readFileSync(new URL(name,stage),'utf8'));
  const tick=async trigger=>worker().scheduled(trigger??cron,env);

  await step('native-access-boundary',async()=>{
   assert.equal((await call('list',{},{})).status,403);
   assert.equal((await call('list',{},actor('10000000-0000-4000-8000-000000000003','outsider@example.com'))).status,403);
   assert.equal((await worker().fetch(new Request('https://wrong.example/'),env,owner)).status,404);
  });
  await step('admission-prevents-dispatch',async()=>{
   apply('001-sample-jobs.sql');
   assert.deepEqual(await value('list',{}),{executionEnabled:false,jobs:[]});
   assert.equal((await call('prepare')).status,503);
   await tick();assert.equal(count(),0);
  });

  let original;
  await step('legacy-receipt-before-upgrade',async()=>{
   activate();
   const prepared=await value('prepare',{},201);
   await value('approve',command(prepared));
   await tick();
   original=await value('inspect',{id:prepared.id});
   assert.equal(verifyStagingReceipt(JSON.stringify(original),prepared.id,prepared.reviewHash).verifiedTasks,2);
   lock();
  });
  await step('ordered-migrations-preserve-receipt',async()=>{
   const ledger=readdirSync(stage).filter(name=>/^\d{3}-[a-z0-9-]+\.sql$/.test(name)).sort();
   assert.ok(ledger.length>=5);assert.equal(ledger[0],'001-sample-jobs.sql');
   for(const [i,filename] of ledger.entries()){
    assert.equal(Number(filename.slice(0,3)),i+1);
    if(i)apply(filename);
   }
   db.close();db=new DatabaseSync(file);env.STAGE_DB=binding(db);
   assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
   assert.equal(count(),1);
   env.STAGING_PHASE='evidence';
   assert.deepEqual(await value('inspect',{id:original.id}),original);
   lock();
  });

  let prepared;
  await step('planner-previews-without-enqueueing',async()=>{
   activate();
   const supported=await value('plan',{objective:'Verify total 1, 2 equals 4; verify word count of "alpha beta" equals 2'});
   assert.equal(supported.supported,true);assert.equal(supported.requiresApproval,true);
   assert.equal(supported.limits.externalActions,false);
   assert.equal((await value('plan',{objective:'Send an email'})).supported,false);
   assert.equal(count(),1);
   prepared=await value('prepare',supported.graph,201);
   assert.deepEqual(prepared.manifest.graph,supported.graph);
  });
  await step('second-account-cannot-control-owner-job',async()=>{
   assert.deepEqual((await value('list',{},200,neighbor)).jobs,[]);
   assert.equal((await call('inspect',{id:prepared.id},neighbor)).status,404);
   assert.equal((await call('approve',command(prepared),neighbor)).status,404);
   assert.equal((await call('cancel',{id:prepared.id},neighbor)).status,404);
  });
  await step('exact-one-use-approval',async()=>{
   assert.equal((await call('approve',{...command(prepared),confirmation:'APPROVE'})).status,403);
   await tick();
   assert.equal((await value('inspect',{id:prepared.id})).state,'awaiting_review');
   assert.equal((await value('approve',command(prepared))).state,'approved');
   assert.equal((await call('approve',command(prepared))).status,409);
  });

  let completed;
  await step('worker-completes-once-and-survives-reopen',async()=>{
   await tick({cron:'@hourly'});
   assert.equal((await value('inspect',{id:prepared.id})).result,null);
   await Promise.all([tick(),tick()]);
   db.close();db=new DatabaseSync(file);env.STAGE_DB=binding(db);
   completed=await value('inspect',{id:prepared.id});
   assert.equal(completed.state,'completed');assert.equal(count(),2);
   assert.equal(completed.result.tasks.at(-1).receipt.output.allMatch,false);
   const before=changes();await tick();assert.equal(changes(),before);
   assert.deepEqual(await value('inspect',{id:prepared.id}),completed);
  });
  await step('read-only-evidence-verifies-independently',async()=>{
   env.STAGING_PHASE='evidence';delete env.STAGING_EXPIRES_AT;
   const before=changes(),receipt=await value('inspect',{id:prepared.id});
   const verified=verifyStagingReceipt(JSON.stringify(receipt),prepared.id,prepared.reviewHash);
   assert.equal(verified.verifiedTasks,5);assert.equal(verified.output.allMatch,false);
   const altered=structuredClone(receipt);altered.result.tasks.at(-1).receipt.output.allMatch=true;
   assert.throws(()=>verifyStagingReceipt(JSON.stringify(altered),prepared.id,prepared.reviewHash));
   assert.equal((await call('inspect',{id:prepared.id},neighbor)).status,404);
   assert.equal((await call('prepare')).status,503);
   assert.equal((await call('approve',command(prepared))).status,503);
   assert.equal((await call('cancel',{id:prepared.id})).status,503);
   await tick();assert.equal(changes(),before);
  });
  await step('relock-preserves-both-receipts',async()=>{
   lock();
   const before=db.prepare('SELECT result FROM agent_stage_jobs ORDER BY id').all();
   assert.deepEqual(await value('list',{}),{executionEnabled:false,jobs:[]});
   assert.equal((await call('inspect',{id:prepared.id})).status,503);
   await tick();
   assert.deepEqual(db.prepare('SELECT result FROM agent_stage_jobs ORDER BY id').all(),before);
   assert.equal(before.length,2);
   assert.ok(before.every(x=>typeof x.result==='string'&&x.result.length>0));
  });
 }catch{
  if(!checks.some(check=>!check.passed))checks.push({id:'disposable-fixture-setup',passed:false});
 }finally{
  try{db?.close();}catch{checks.push({id:'disposable-fixture-close',passed:false});}
  try{if(dir)rmSync(dir,{force:true,recursive:true});}catch{checks.push({id:'disposable-fixture-cleanup',passed:false});}
 }
 return {schema:'eternyx-hosted-staging-rehearsal-v1',passed:checks.length===10&&checks.every(x=>x.passed),
  scope:'disposable-local-fixture',liveDeploymentVerified:false,checks};
}
