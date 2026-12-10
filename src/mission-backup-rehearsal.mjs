import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openObjectiveQueue} from './objective-queue.mjs';
import {openDurableScheduler} from './durable-scheduler.mjs';
import {objectiveAdapter,runScheduler} from './mission-scheduler.mjs';

const scope={actor:'restore-rehearsal',tenant:'synthetic'};
const stores=['objectives.sqlite','scheduler.sqlite'];
const graph={objective:'Verify local backup and recovery',tasks:[
 {id:'first',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},
 {id:'second',tool:'math.sum',input:{values:[10,20]},dependsOn:['first']}
]};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const open=(dir,clock)=>{
 const store=openObjectiveQueue(join(dir,stores[0]),{mode:'local-rehearsal',clock});
 try{
  const q=store.scope(scope), scheduler=openDurableScheduler(join(dir,stores[1]),{mode:'local-rehearsal',clock});
  const adapter=objectiveAdapter('objectives',q);
  return {q,scheduler,adapter,store,close(){try{scheduler.close();}finally{store.close();}}};
 }catch(e){store.close();throw e;}
};

// Fixed fixtures only. Both stores are closed before taking the paired
// snapshot. This is not an online backup command and accepts no paths or data.
export async function rehearseMissionBackup(){
 const root=mkdtempSync(join(tmpdir(),'eternyx-backup-rehearsal-'));
 const source=join(root,'source'), backup=join(root,'backup'), target=join(root,'restored');
 let opened=null,now=1000;
 const clock=()=>now;
 const checks=[];
 try{
  for(const dir of [source,backup,target])mkdirSync(dir,{mode:0o700});
  opened=open(source,clock);
  let {q,scheduler,adapter}=opened;
  const historical=q.submit({eventId:'historical',priority:1,graph});
  q.approve(approve(historical));
  const [settled]=await runScheduler(scheduler,[adapter]);
  assert.equal(settled?.decision.state,'settled');
  const prior=q.inspect(historical.id);
  assert.equal(prior.state,'completed');
  assert.equal(prior.result.tasks.length,2);

  const active=q.submit({eventId:'in-flight',priority:1,graph});
  q.approve(approve(active));
  const outer=scheduler.claim('objectives',active.id,active.reviewHash);
  // A distinct process leaves an in-flight claim, then exits. It only
  // receives the fixed fixture path and event created above.
  const child=`
   import {openObjectiveQueue} from ${JSON.stringify(new URL('./objective-queue.mjs',import.meta.url).href)};
   import {runVerifiedTool} from ${JSON.stringify(new URL('./core.mjs',import.meta.url).href)};
   const [path,id]=process.argv.slice(1);
   const store=openObjectiveQueue(path,{mode:'local-rehearsal',clock:()=>1000});
   try{
    const q=store.scope(${JSON.stringify(scope)}), inner=q.claimNext(id);
    const receipt=runVerifiedTool('math.sum',{values:[2,3]},'first');
    q.recordCheckpoint({id,token:inner.token,taskId:'first',receipt,threadId:1});
    console.log(inner.fence);
   }finally{store.close();}
  `;
  const fence=Number(execFileSync(process.execPath,['--disable-warning=ExperimentalWarning','--input-type=module','-e',child,join(source,stores[0]),active.id],{encoding:'utf8',timeout:10000,maxBuffer:8192}).trim());
  assert.ok(Number.isSafeInteger(fence)&&fence>0);
  scheduler.bindInner(outer,fence);
  const before=q.checkpoints(active.id);
  assert.equal(before.length,1);
  const audit=scheduler.verify();
  assert.equal(audit.valid,true);
  opened.close();opened=null;
  checks.push('paired-store-fixture-quiesced');

  const manifest=stores.map(name=>({name,digest:sha(join(source,name))}));
  for(const {name,digest} of manifest){
   copyFileSync(join(source,name),join(backup,name),constants.COPYFILE_EXCL);
   assert.equal(sha(join(backup,name)),digest);
  }
  rmSync(source,{recursive:true});
  for(const {name,digest} of manifest){
   copyFileSync(join(backup,name),join(target,name),constants.COPYFILE_EXCL);
   assert.equal(sha(join(target,name)),digest);
  }
  checks.push('paired-snapshot-restored-and-byte-verified');

  opened=open(target,clock);
  ({q,scheduler,adapter}=opened);
  assert.deepEqual(q.inspect(historical.id),prior);
  assert.deepEqual(q.checkpoints(active.id),before);
  assert.deepEqual(scheduler.verify(),audit);
  checks.push('historical-receipts-checkpoint-and-audit-preserved');
  const other=opened.store.scope({actor:scope.actor,tenant:'other-tenant'});
  assert.deepEqual(other.list(),[]);
  assert.throws(()=>other.inspect(historical.id));
  checks.push('foreign-tenant-cannot-read-restored-mission');

  assert.equal(q.inspect(active.id).state,'running');
  assert.equal(q.recoverExpired().interrupted,0);
  now+=scheduler.leaseMs+1;
  assert.equal(q.recoverExpired().interrupted,1);
  scheduler.register(adapter);
  assert.equal(scheduler.recoverExpired().quarantined,1);
  assert.throws(()=>scheduler.settle(outer,'completed'),/SCHEDULER_CLAIM_LOST/);
  assert.deepEqual(await runScheduler(scheduler,[adapter]),[]);
  assert.equal(q.inspect(active.id).state,'interrupted');
  checks.push('interrupted-work-not-dispatched-automatically');

  const independent=q.submit({eventId:'independent',priority:1,graph});
  q.approve(approve(independent));
  const separate=await runScheduler(scheduler,[adapter]);
  assert.deepEqual(separate.map(run=>run.key),['objectives:'+independent.id]);
  assert.equal(q.inspect(independent.id).state,'completed');
  assert.equal(q.inspect(active.id).state,'interrupted');
  assert.deepEqual(q.checkpoints(active.id),before);
  checks.push('unrelated-approved-work-runs-during-quarantine');

  const preview=scheduler.previewReconciliation('objectives',active.id);
  assert.equal(preview.action,'reviewed-resume');
  assert.equal(preview.checkpointCount,1);
  const request={store:'objectives',workId:active.id,reconciliationHash:preview.reconciliationHash,confirmation:'RECONCILE '+preview.reconciliationHash};
  assert.throws(()=>scheduler.reconcile({...request,confirmation:'yes'}),/APPROVAL_REQUIRED/);
  assert.equal(q.inspect(active.id).state,'interrupted');
  const resumed=scheduler.reconcile(request);
  assert.deepEqual(resumed,{state:'pending',action:'reviewed-resume',executionPerformed:false});
  assert.throws(()=>scheduler.reconcile(request),/RECOVERY_INACTIVE/);
  checks.push('exact-one-use-recovery-approval-required');

  let resumedWithCheckpoint=false;
  const checkedAdapter={...adapter,async execute(claim,candidate){
   // Observe the actual queue claim handed to the worker, not just the
   // final task count: the first step must already be seeded as completed.
   assert.deepEqual(Object.keys(claim.checkpoints),['first']);
   assert.deepEqual(claim.checkpoints.first.receipt,before[0].receipt);
   resumedWithCheckpoint=true;
   return adapter.execute(claim,candidate);
  }};
  const [done]=await runScheduler(scheduler,[checkedAdapter]);
  assert.equal(resumedWithCheckpoint,true);
  assert.equal(done?.decision.state,'settled');
  assert.ok(done.claim.fence>outer.fence);
  const after=q.checkpoints(active.id), result=q.inspect(active.id);
  assert.deepEqual(after.slice(0,1),before);
  assert.deepEqual(after.map(c=>c.taskId),['first','second']);
  assert.equal(result.state,'completed');
  assert.deepEqual(result.result.tasks.map(t=>t.receipt.output.sum),[5,30]);
  assert.deepEqual(q.inspect(historical.id),prior);
  assert.equal(scheduler.verify().valid,true);
  assert.deepEqual(await runScheduler(scheduler,[adapter]),[]);
  checks.push('only-unfinished-work-completed-and-audit-verified');
  for(const {name,digest} of manifest)assert.equal(sha(join(backup,name)),digest);
  checks.push('restore-did-not-modify-backup');
  return {state:'passed',checks,externalActions:false,hostedRecoveryVerified:false};
 }finally{
  try{opened?.close();}finally{rmSync(root,{recursive:true,force:true});}
 }
}
