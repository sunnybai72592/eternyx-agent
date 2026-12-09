import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {objectiveAdapter,runScheduler} from '../src/mission-scheduler.mjs';
import {runVerifiedTool} from '../src/core.mjs';
const owner={actor:'owner',tenant:'local'};
const graph={objective:'Crash boundary sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']}]};
const child=fileURLToPath(new URL('../scripts/drill-reconciliation-boundary.mjs',import.meta.url));
const cli=fileURLToPath(new URL('../src/mission-scheduler-cli.mjs',import.meta.url));
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-recovery-boundary-')),queuePath=join(dir,'objective.sqlite'),schedulerPath=join(dir,'scheduler.sqlite');
 let now=Date.now();const opts={mode:'local-rehearsal',clock:()=>now},handles=[];
 const track=x=>{handles.push(x);return x};
 t.after(()=>{for(const x of handles.reverse())x.close();rmSync(dir,{recursive:true,force:true})});
 return {queuePath,schedulerPath,openQueue:()=>track(openObjectiveQueue(queuePath,opts)),openScheduler:()=>track(openDurableScheduler(schedulerPath,opts)),clock:()=>now,advance:n=>now+=n};
}
function prepare(f){
 const store=f.openQueue(),q=store.scope(owner),s=f.openScheduler(),a=objectiveAdapter('objectives',q);
 const p=q.submit({eventId:'boundary',priority:1,graph});
 q.approve({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 const outer=s.claim('objectives',p.id,p.reviewHash),inner=q.claimNext(p.id);
 s.bindInner(outer,inner.fence);
 q.recordCheckpoint({id:p.id,token:inner.token,taskId:'a',receipt:runVerifiedTool('math.sum',{values:[2,3]},'a'),threadId:1});
 q.settle({id:p.id,token:inner.token,outcome:'interrupted',result:null,error:'CLAIM_EXPIRED'});
 f.advance(60000);s.recoverExpired();s.register(a);
 const preview=s.previewReconciliation('objectives',p.id);
 assert.equal(preview.action,'reviewed-resume');
 const request={store:'objectives',workId:p.id,reconciliationHash:preview.reconciliationHash,confirmation:'RECONCILE '+preview.reconciliationHash};
 const checkpoints=q.checkpoints(p.id);store.close();s.close();
 return {p,preview,request,checkpoints};
}
for(const boundary of ['before-inner','after-inner','after-outer']){
 test('real process kill at reconciliation boundary: '+boundary,{timeout:30000,skip:process.platform==='win32'?'POSIX SIGKILL acceptance':false},async t=>{
  const f=fixture(t),{p,preview,request,checkpoints}=prepare(f);
  const killed=spawnSync(process.execPath,[child,f.queuePath,f.schedulerPath,boundary,JSON.stringify(request),String(f.clock())],{encoding:'utf8',timeout:12000});
  assert.ifError(killed.error);assert.equal(killed.signal,'SIGKILL',killed.stderr);assert.equal(killed.status,null);
  const q=f.openQueue().scope(owner),s=f.openScheduler(),a=objectiveAdapter('objectives',q);s.register(a);
  assert.equal(s.verify().valid,true);assert.deepEqual(q.checkpoints(p.id),checkpoints);
  assert.equal(q.inspect(p.id).state,boundary==='before-inner'?'interrupted':'approved');
  assert.equal(q.recoveryResumeReceipt(p.id),boundary==='before-inner'?null:preview.reconciliationHash);
  const expiry=q.inspect(p.id).expiresAt;
  if(boundary!=='after-outer'){
   assert.equal(s.status().counts.dead,1);
   const [pending]=s.reconciliationStatus().reviewRequired;
   assert.equal(pending.recoveryStage,'intent-recorded');assert.equal(pending.reconciliationHash,preview.reconciliationHash);assert.equal(pending.attempts,1);
   assert.deepEqual(s.previewReconciliation('objectives',p.id),preview);
   assert.deepEqual(await runScheduler(s,[a]),[]);
   assert.throws(()=>s.reconcile({...request,confirmation:'yes'}),/APPROVAL_REQUIRED/);
   assert.deepEqual(s.reconcile(request),{state:'pending',action:'reviewed-resume',executionPerformed:false});
  }else{
   assert.equal(s.status().counts.pending,1);assert.deepEqual(s.reconciliationStatus().reviewRequired,[]);
  }
  if(boundary!=='before-inner')assert.equal(q.inspect(p.id).expiresAt,expiry);
  assert.throws(()=>s.reconcile(request),/RECOVERY_INACTIVE/);
  assert.equal(s.events().filter(e=>e.kind==='recovery_resume_intent').length,1);
  assert.equal(s.events().filter(e=>e.kind==='reconciled_resume').length,1);
  const [result]=await runScheduler(s,[a]);assert.equal(result.decision.state,'settled');assert.equal(result.claim.fence,2);assert.equal(result.claim.attempt,2);
  const done=q.inspect(p.id);assert.equal(done.state,'completed');
  assert.deepEqual(done.result.tasks.map(x=>x.receipt.output.sum),[5,30]);
  assert.deepEqual(q.checkpoints(p.id)[0],checkpoints[0]);assert.equal(q.checkpoints(p.id).length,2);
  assert.deepEqual(await runScheduler(s,[a]),[]);assert.equal(s.verify().valid,true);
 });
}
test('operator report includes ambiguous interruptions, excludes terminal failures and does not mutate work state',t=>{
 const f=fixture(t),s=f.openScheduler(),h='a'.repeat(64);
 s.settle(s.claim('fixture','interrupted',h),'interrupted',{error:'WORKER_CRASHED'});
 s.settle(s.claim('fixture','terminal',h),'failed',{error:'POLICY_DENIED'});
 const leased=s.claim('fixture','leased',h);f.advance(60000);
 const before=s.status(),events=s.events();
 const report=s.reconciliationStatus();assert.equal(report.automaticRetry,false);
 assert.deepEqual(report.reviewRequired.map(x=>[x.work_id,x.recoveryStage]),[['interrupted','awaiting-review'],['leased','awaiting-quarantine']]);
 assert.deepEqual(s.status(),before);assert.deepEqual(s.events(),events);
 assert.equal(s.recoverExpired().quarantined,1);
 assert.equal(s.reconciliationStatus().reviewRequired.find(x=>x.work_id===leased.workId).recoveryStage,'awaiting-review');
});
test('local reconciliation CLI reports explicit interruption without granting approval',t=>{
 const f=fixture(t),s=f.openScheduler();s.settle(s.claim('fixture','interrupted','a'.repeat(64)),'interrupted',{error:'WORKER_CRASHED'});s.close();
 const output=spawnSync(process.execPath,[cli,'reconciliation'],{encoding:'utf8',env:{...process.env,ETERNYX_MISSION_SCHEDULER_PATH:f.schedulerPath},timeout:10000});
 assert.ifError(output.error);assert.equal(output.status,0,output.stderr);
 const report=JSON.parse(output.stdout);assert.equal(report.automaticRetry,false);assert.equal(report.reviewRequired[0].work_id,'interrupted');assert.equal(report.reviewRequired[0].reconciliationHash,null);
});
