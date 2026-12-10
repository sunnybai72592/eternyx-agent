import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createStagingWorker} from '../staging/worker.mjs';
import {verifyStagingReceipt} from '../src/staging-receipt.mjs';

const origin='https://eternyx-agent-private-staging.example.workers.dev',aud='0'.repeat(64);
const owner={access:{aud,getIdentity:async()=>({user_uuid:'baea44de-405a-4ef8-bc5b-fc9b5752fc0d',email:'fixture@example.com'})}};
const other={access:{aud,getIdentity:async()=>({user_uuid:'baea44de-405a-4ef8-bc5b-fc9b5752fc0e',email:'other@example.com'})}};
const cron={cron:'* * * * *'};
const schema=name=>readFileSync(new URL('../staging/'+name+'.sql',import.meta.url),'utf8');

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-dispatch-')),path=join(dir,'jobs.db');
 let db=new DatabaseSync(path),now=Date.now(),gate=null,claimed=0,onClaim=null;
 db.exec(schema('001-sample-jobs'));
 const binding={prepare(sql){return {bind(...args){ return {
  async first(){
   if(gate&&sql.startsWith("UPDATE agent_stage_jobs SET state='running',claimed_at=? WHERE id=?"))await gate;
   const x=db.prepare(sql).get(...args);
   if(x&&sql.startsWith("UPDATE agent_stage_jobs SET state='running'")){claimed++;onClaim?.();}
   return x??null;
  },
  async all(){return {results:db.prepare(sql).all(...args)};},
  async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}
 };}};}};
 const env={STAGING_HOST:new URL(origin).hostname,ACCESS_AUD:aud,STAGING_PHASE:'active',STAGING_ALLOW_EMAILS:'fixture@example.com,other@example.com',STAGING_EXPIRES_AT:String(now+600000),STAGING_SAMPLE_DISPATCH:'1',STAGE_DB:binding};
 let worker=createStagingWorker({clock:()=>now});
 const tasks=[],ctx={...owner,waitUntil(p){tasks.push(p);}};
 const api=(name,body={},opts=ctx)=>worker.fetch(new Request(origin+'/api/'+name,{method:'POST',headers:{origin,'x-eternyx-staging':'1','content-type':'application/json'},body:JSON.stringify(body)}),env,opts);
 const prepare=async body=>{const r=await api('prepare',body);assert.equal(r.status,201);return r.json();};
 const approve=(j,opts,confirmation=j.approvalCommand)=>api('approve',{id:j.id,reviewHash:j.reviewHash,confirmation},opts);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 return {api,prepare,approve,env,tasks,ctx,tick:ms=>now+=ms,claimed:()=>claimed,cron:()=>worker.scheduled(cron,env),
  afterClaim:fn=>{onClaim=fn;},
  addSchema:name=>db.exec(schema(name)),
  reopen:()=>{db.close();db=new DatabaseSync(path);worker=createStagingWorker({clock:()=>now});},
  hold:()=>{let release;gate=new Promise(r=>{release=r;});return release;}
 };
}
test('exact browser approval completes a fixed sample without cron and receipt survives reopening',async t=>{
 const f=fixture(t),j=await f.prepare();
 assert.equal((await f.approve(j)).status,200);
 assert.equal(f.tasks.length,1);
 await f.tasks[0];f.reopen();
 const r=await (await f.api('inspect',{id:j.id})).json();
 assert.equal(r.state,'completed');
 assert.deepEqual(r.result.tasks.map(x=>x.receipt.output.sum),[45,45]);
 assert.equal(verifyStagingReceipt(JSON.stringify(r),j.id,j.reviewHash).verifiedTasks,2);
 assert.equal((await f.api('inspect',{id:j.id},other)).status,404);
 assert.equal((await f.approve(j)).status,409);
 assert.equal(f.tasks.length,1);
});
test('never dispatches without an exact owner approval or while admission is locked',async t=>{
 const f=fixture(t),j=await f.prepare();
 assert.equal((await f.approve(j,f.ctx,'APPROVE incorrect')).status,403);
 assert.equal((await f.approve(j,{...other,waitUntil(p){f.tasks.push(p);}})).status,404);
 f.env.STAGING_PHASE='admission';
 assert.equal((await f.approve(j)).status,503);
 assert.equal(f.tasks.length,0);
 assert.equal(f.claimed(),0);
});
test('ordinary cron can win the race but commits exactly one receipt',async t=>{
 const f=fixture(t),j=await f.prepare(),release=f.hold();
 try{assert.equal((await f.approve(j)).status,200);await f.cron();}finally{release();}
 await Promise.all(f.tasks);
 assert.equal(f.claimed(),1);
 assert.equal((await (await f.api('inspect',{id:j.id})).json()).state,'completed');
});
test('flag off, unknown flag, and absent lifetime hook keep cron behavior',async t=>{
 for(const variant of ['absent','other','nohook','rejected']){
  const f=fixture(t),j=await f.prepare();let ctx=f.ctx;
  if(variant==='absent')delete f.env.STAGING_SAMPLE_DISPATCH;
  if(variant==='other')f.env.STAGING_SAMPLE_DISPATCH='true';
  if(variant==='nohook')ctx=owner;
  if(variant==='rejected')ctx={...owner,waitUntil(){throw Error('no context');}};
  assert.equal((await f.approve(j,ctx)).status,200);
  assert.equal(f.tasks.length,0);
  assert.equal((await (await f.api('inspect',{id:j.id})).json()).state,'approved');
  await f.cron();
  assert.equal((await (await f.api('inspect',{id:j.id})).json()).state,'completed');
 }
});
test('custom totals and checkpoint mode remain scheduled',async t=>{
 const f=fixture(t);f.addSchema('002-reconcile-totals');
 const custom=await f.prepare({values:[3,4],expected:7});
 assert.equal((await f.approve(custom)).status,200);
 f.env.STAGING_CHECKPOINTS='1';
 const sample=await f.prepare();
 assert.equal((await f.approve(sample)).status,200);
 assert.equal(f.tasks.length,0);
 assert.equal(f.claimed(),0);
});
test('expired approval never registers work',async t=>{
 const f=fixture(t),j=await f.prepare();
 f.tick(300001);
 assert.equal((await f.approve(j)).status,409);
 assert.equal(f.tasks.length,0);
});

test('legacy paths do not publish after their claim or staging window closes',async t=>{
 for(const path of ['approval','cron']){
  for(const boundary of ['claim','window','relock']){
   const f=fixture(t),j=await f.prepare();
   f.afterClaim(()=>{
    if(boundary==='claim')f.tick(300000);
    if(boundary==='window')f.tick(600000);
    if(boundary==='relock')f.env.STAGING_PHASE='evidence';
   });
   assert.equal((await f.approve(j,path==='cron'?owner:f.ctx)).status,200);
   if(path==='cron')await f.cron();
   else await Promise.all(f.tasks);
   assert.equal(f.claimed(),1);
   f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
   const hidden=await f.api('inspect',{id:j.id});
   assert.equal(hidden.status,404,`${path}: ${boundary}`);
   assert.deepEqual((await (await f.api('list')).json()).jobs,[]);
  }
 }
});
test('a receipt survives relocking without reopening execution',async t=>{
 const f=fixture(t),j=await f.prepare();
 assert.equal((await f.approve(j)).status,200);
 await Promise.all(f.tasks);
 const before=await (await f.api('inspect',{id:j.id})).json();
 f.env.STAGING_PHASE='admission';
 assert.equal((await f.api('prepare')).status,503);
 f.env.STAGING_PHASE='evidence';delete f.env.STAGING_EXPIRES_AT;
 f.reopen();
 const read=await f.api('inspect',{id:j.id});
 assert.equal(read.status,200);
 const after=await read.json();
 assert.deepEqual(after.result,before.result);
 assert.equal(verifyStagingReceipt(JSON.stringify(after),j.id,j.reviewHash).verifiedTasks,2);
 for(const action of ['inspect','approve','cancel']){
  if(action==='inspect')assert.equal((await f.api(action,{id:j.id},other)).status,404);
  else if(action==='approve')assert.equal((await f.approve(j)).status,503);
  else assert.equal((await f.api(action,{id:j.id})).status,503);
 }
 assert.deepEqual((await (await f.api('list',{},other)).json()).jobs,[]);
});
