import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStagingWorker} from '../staging/worker.mjs';
import {verifyStagingReceipt} from './staging-receipt.mjs';

const sqlHead={
 claim:"UPDATE agent_stage_jobs SET state='running',claimed_at=?1,checkpoint='[]'",
 prefix:'UPDATE agent_stage_jobs SET checkpoint=?',
 complete:"UPDATE agent_stage_jobs SET state='completed',result=?,checkpoint=NULL",
 cancel:"UPDATE agent_stage_jobs SET state='cancelled',claimed_at=NULL,checkpoint=NULL",
 readPrefix:"SELECT * FROM agent_stage_jobs WHERE state='running' AND checkpoint IS NOT NULL"
};
const host='eternyx-agent-private-staging.drill.workers.dev',origin='https://'+host,aud='b'.repeat(64);
const owner={access:{aud,getIdentity:async()=>({user_uuid:'10000000-0000-4000-8000-000000000003',email:'drill@example.com'})}};
const stage=new URL('../staging/',import.meta.url), migrations=readdirSync(stage).filter(x=>/^\d{3}-[a-z0-9-]+\.sql$/.test(x)).sort();
const waitForSignal=(promise)=>{
 let timer;
 return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('DRILL_PAUSE_NOT_REACHED')),2500);})])
  .finally(()=>clearTimeout(timer));
};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const failure=()=>Error('SYNTHETIC_STORAGE_INTERRUPTION');

async function scenario(work){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-checkpoint-drill-')),path=join(dir,'fixture.sqlite');
 let db,injector,used=0,job;
 const time=Date.UTC(2026,0,1);
 const env={STAGING_HOST:host,ACCESS_AUD:aud,STAGING_ALLOW_EMAILS:'drill@example.com',
  STAGING_PHASE:'active',STAGING_EXPIRES_AT:String(time+1800000),STAGING_CHECKPOINTS:'1'};
 const worker=()=>createStagingWorker({clock:()=>time});
 function open(){
  db=new DatabaseSync(path);
  env.STAGE_DB={prepare(sql){return {bind(...params){
   const stmt=db.prepare(sql), read=()=>stmt.get(...params)??null;
   return {first:async()=>{
    if(injector&&sql.startsWith(sqlHead[injector.target])){
     const {phase,hold}=injector;injector=null;used++;
     if(hold){const value=read();hold.reached.resolve();await hold.release.promise;return value;}
     if(phase==='after')read();
     throw failure();
    }
    return read();
   },all:async()=>({results:stmt.all(...params)}),run:async()=>({meta:{changes:Number(stmt.run(...params).changes)}})};
  }};}};
 }
 const reopen=()=>{db.close();open();};
 const call=(action,input)=>worker().fetch(new Request(origin+'/api/'+action,{method:'POST',
  headers:{origin,'Content-Type':'application/json','X-Eternyx-Staging':'1'},body:JSON.stringify(input)}),env,owner);
 const tick=()=>worker().scheduled({cron:'* * * * *'},env);
 const cancel=()=>call('cancel',{id:job.id});
 const row=()=>db.prepare('SELECT state,checkpoint,result,claimed_at FROM agent_stage_jobs WHERE id=?').get(job.id);
 const assertState=(state,steps)=>{
  const current=row();assert.equal(current.state,state);
  if(state==='running')assert.equal(JSON.parse(current.checkpoint).length,steps);
  else assert.equal(current.checkpoint,null);
  if(state!=='completed')assert.equal(current.result,null);
 };
 const finish=async()=>{
  for(let i=0;i<3;i++)await tick();
  assertState('completed');
  const first=(await (await call('inspect',{id:job.id})).json());
  assert.equal(verifyStagingReceipt(JSON.stringify(first),job.id,job.reviewHash).verifiedTasks,5);
  const writes=db.prepare('SELECT total_changes() AS n').get().n;
  await tick();
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,writes);
 };
 try{
  open();for(const name of migrations)db.exec(readFileSync(new URL(name,stage),'utf8'));
  const prepared=await call('prepare',{values:[12,25,8],expected:45,text:'alpha beta',expectedWords:2});
  assert.equal(prepared.status,201);
  job=await prepared.json();
  assert.equal((await call('approve',{id:job.id,reviewHash:job.reviewHash,confirmation:job.approvalCommand})).status,200);
  await work({tick,cancel,finish,reopen,row,assertState,lock:()=>{env.STAGING_PHASE='admission';delete env.STAGING_EXPIRES_AT;},
   arm:(target,phase)=>{injector={target,phase};},suspendRead:()=>{const hold={reached:deferred(),release:deferred()};
    injector={target:'readPrefix',hold};return hold;},assertInjected:()=>assert.equal(used,1)});
 }finally{try{db?.close();}finally{rmSync(dir,{recursive:true,force:true});}}
}

const drills=[];
for(const target of ['claim','prefix','complete','cancel'])for(const phase of ['before','after']){
 drills.push([target+'-'+phase+'-commit',async h=>{
  if(target==='complete'){await h.tick();await h.tick();h.assertState('running',4);}
  if(target==='cancel'){await h.tick();h.assertState('running',2);}
  h.arm(target,phase);
  if(target==='cancel')assert.equal((await h.cancel()).status,503);
  else await assert.rejects(h.tick,/SYNTHETIC_STORAGE_INTERRUPTION/);
  h.assertInjected();
  h.reopen();
  if(target==='claim')h.assertState(phase==='before'?'approved':'running',0);
  if(target==='prefix')h.assertState('running',phase==='before'?0:1);
  if(target==='complete')h.assertState(phase==='before'?'running':'completed',4);
  if(target==='cancel'){
   h.assertState(phase==='before'?'running':'cancelled',2);
   assert.equal((await h.cancel()).status,phase==='before'?200:409);
   await h.tick();h.assertState('cancelled');return;
  }
  await h.finish();
 }]);
}
for(const choice of ['cancel','relock']){
 drills.push([choice+'-while-resuming',async h=>{
  await h.tick();h.assertState('running',2);
  const before=h.row(), hold=h.suspendRead(), pending=h.tick();
  // Observe rejection immediately, even if the fixture never reaches its barrier.
  pending.catch(()=>{});
  try{
   await waitForSignal(hold.reached.promise);
   if(choice==='cancel')assert.equal((await h.cancel()).status,200);
   else h.lock();
  }finally{hold.release.resolve();await pending;}
  h.assertInjected();h.reopen();
  if(choice==='cancel')h.assertState('cancelled');
  else assert.deepEqual(h.row(),before);
  const final=h.row();await h.tick();assert.deepEqual(h.row(),final);
 }]);
}

export async function runStagingCheckpointDrill(){
 const checks=[];
 for(const [id,work] of drills){
  try{await scenario(work);checks.push({id,passed:true});}
  catch{checks.push({id,passed:false});}
 }
 return {schema:'eternyx-checkpoint-drill-v1',passed:checks.length===10&&checks.every(x=>x.passed),
  scope:'disposable-local-fixtures',liveDeploymentVerified:false,checks};
}
