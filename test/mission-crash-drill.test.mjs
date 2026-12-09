import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {openAuditChain} from '../src/audit-chain.mjs';
import {runMission} from '../src/mission-runner.mjs';
import {objectiveAdapter,runScheduler} from '../src/mission-scheduler.mjs';
import {randomBytes} from 'node:crypto';
const owner={actor:'owner',tenant:'local'};
const graph={objective:'Drilled reviewed sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']},{id:'c',tool:'math.sum',input:{values:[1,1]},dependsOn:['b']}]};
const req=(eventId='e',priority=1)=>({eventId,priority,graph});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const WORKER=new URL('../src/objective-worker-process.mjs',import.meta.url);

// A worker process that checkpoints the first task and then dies, so the
// supervisor is left holding a claim whose owner is gone.
function crashingWorker(){
 const code=`
  import {createGraphSession} from ${JSON.stringify(new URL('../src/graph.mjs',import.meta.url).href)};
  const message=process.argv[2]?JSON.parse(process.argv[2]):null;
 `;
 return code;
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-drill-'));
 const queuePath=join(dir,'queue.sqlite'),schedulerPath=join(dir,'scheduler.sqlite'),auditPath=join(dir,'audit.sqlite');
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return {dir,queuePath,schedulerPath,auditPath};
}

test('a mission killed mid-run leaves a durable claim that a restart fences and resumes',{timeout:60000},async t=>{
 const {queuePath,schedulerPath,auditPath}=fixture(t);
 const store=openObjectiveQueue(queuePath,{mode:'local-rehearsal'});
 const q=store.scope(owner);
 const record=q.submit(req('drill',2));
 q.approve(approval(record));
 const outer=openDurableScheduler(schedulerPath,{mode:'local-rehearsal'});
 const outerClaim=outer.claim('objectives',record.id,record.reviewHash);
 // A separate supervisor process runs the reviewed graph. It checkpoints the
 // first task and then hangs, so the drill can kill it mid-mission.
 const holder=spawn(process.execPath,[new URL('../scripts/drill-supervisor.mjs',import.meta.url).pathname,queuePath,'hang-after-checkpoint'],{stdio:['ignore','pipe','inherit']});
 let out='';
 holder.stdout.on('data',chunk=>{out+=chunk;});
 // Wait until the first task is durably checkpointed.
 const deadline=Date.now()+20000;
 while(Date.now()<deadline){
  const open=openObjectiveQueue(queuePath,{mode:'local-rehearsal'});
  try{ if(open.scope(owner).checkpoints(record.id).length>0)break; }finally{open.close();}
  await new Promise(r=>setTimeout(r,100));
 }
 const checkpointed=q.inspect(record.id);
 outer.bindInner(outerClaim,checkpointed.fence);
 outer.close();
 holder.kill('SIGKILL');
 await once(holder,'exit');
 // The claim is now owned by a dead process, but its lease is still live, so
 // the objective stays running: a dead owner is not the same as an expired
 // claim.
 const afterKill=q.inspect(record.id);
 assert.equal(afterKill.state,'running');
 assert.equal(q.recoverExpired().interrupted,0);
 assert.deepEqual(q.checkpoints(record.id).map(c=>c.taskId),['a']);
 // The next reader observes the passage of time, so the lease expires and the
 // stale claim is fenced out.
 const later=openObjectiveQueue(queuePath,{mode:'local-rehearsal',clock:()=>Date.now()+120000});
 const lq=later.scope(owner);
 const recovery=lq.recoverExpired();
 assert.equal(recovery.interrupted,1);
 assert.equal(lq.inspect(record.id).state,'interrupted');
 // The objective is never silently retried: a fresh reviewed resume is needed.
 assert.equal(await lq.dispatchNext(),null);
 const recoveredOuter=openDurableScheduler(schedulerPath,{mode:'local-rehearsal',clock:()=>Date.now()+120000});
 try{
  recoveredOuter.register(objectiveAdapter('objectives',lq));
  assert.equal(recoveredOuter.recoverExpired().quarantined,1);
  const preview=recoveredOuter.previewReconciliation('objectives',record.id);
  assert.equal(preview.action,'reviewed-resume');assert.equal(preview.checkpointCount,1);
  const request={store:'objectives',workId:record.id,reconciliationHash:preview.reconciliationHash,confirmation:'RECONCILE '+preview.reconciliationHash};
  assert.throws(()=>recoveredOuter.reconcile({...request,confirmation:'yes'}),/APPROVAL_REQUIRED/);
  assert.equal(lq.inspect(record.id).state,'interrupted');
  assert.deepEqual(recoveredOuter.reconcile(request),{state:'pending',action:'reviewed-resume',executionPerformed:false});
  assert.equal(lq.inspect(record.id).state,'approved');
  assert.throws(()=>recoveredOuter.reconcile(request),/RECOVERY_INACTIVE/);
  assert.throws(()=>recoveredOuter.claim('objectives',record.id,'a'.repeat(64)),/REVIEW_MISMATCH/);
  const [scheduled]=await runScheduler(recoveredOuter,[objectiveAdapter('objectives',lq)]);
  assert.equal(scheduled.decision.state,'settled');assert.equal(scheduled.claim.fence,2);
  assert.equal(recoveredOuter.verify().valid,true);
 }finally{recoveredOuter.close();}
 const done=lq.inspect(record.id);
 assert.equal(done.state,'completed');
 // Every task ran exactly once: the checkpoint set matches the graph, and the
 // result carries one verified receipt per task with no duplicates.
 const checkpoints=lq.checkpoints(record.id);
 assert.deepEqual(checkpoints.map(c=>c.taskId),['a','b','c']);
 assert.equal(done.result.tasks.length,3);
 assert.equal(new Set(done.result.tasks.map(x=>x.id)).size,3);
 assert.deepEqual(done.result.tasks.map(x=>x.receipt.output.sum),[5,30,2]);
 later.close();store.close();
});
test('the scheduler ledger shows no gap, duplicate or phantom work after a restart',{timeout:60000},async t=>{
 const {queuePath,schedulerPath,auditPath}=fixture(t);
 const key=randomBytes(48);
 const store=openObjectiveQueue(queuePath,{mode:'local-rehearsal'});
 const q=store.scope(owner);
 const record=q.submit(req('ledger',2));
 q.approve(approval(record));
 const audit=openAuditChain(auditPath,{key});
 audit.append(owner,'mission.started',{objectiveId:record.id});
 const holder=spawn(process.execPath,['-e',`
  const {openObjectiveQueue}=await import(${JSON.stringify(new URL('../src/objective-queue.mjs',import.meta.url).href)});
  const store=openObjectiveQueue(${JSON.stringify(queuePath)},{mode:'local-rehearsal'});
  store.scope(${JSON.stringify(owner)}).claimNext();
  setInterval(()=>{},1000);
 `],{stdio:['ignore','ignore','inherit']});
 await new Promise(r=>setTimeout(r,300));
 holder.kill('SIGKILL');
 await once(holder,'exit');
 audit.append(owner,'mission.interrupted',{objectiveId:record.id});
 const scheduler=openDurableScheduler(schedulerPath,{mode:'local-rehearsal'});
 // The scheduler fences the stale work item and never invents a second one.
 const claim=scheduler.claim('objectives',record.id);
 assert.equal(claim.fence,1);
 assert.throws(()=>scheduler.claim('objectives',record.id),/WORK_ITEM_ALREADY_LEASED/);
 scheduler.close();
 // The audit chain is intact and records the interruption honestly.
 const report=audit.verify();
 assert.equal(report.valid,true);
 assert.equal(report.entries,2);
 const events=audit.entries(owner).map(e=>e.event).sort();
 assert.deepEqual(events,['mission.interrupted','mission.started']);
 audit.close();store.close();
});
test('a mission run through the runner completes and leaves a verifiable audit trail',async t=>{
 const {queuePath,schedulerPath,auditPath}=fixture(t);
 const key=randomBytes(48);
 const store=openObjectiveQueue(queuePath,{mode:'local-rehearsal'});
 const q=store.scope(owner);
 const record=q.submit(req('runner',2));
 q.approve(approval(record));
 store.close();
 const report=await runMission({queuePath,schedulerPath,auditPath,scope:owner,key});
 assert.equal(report.completed,1);
 assert.equal(report.deadLettered,0);
 assert.equal(report.auditValid,true);
 assert.equal(report.schedulerValid,true);
 const audit=openAuditChain(auditPath,{key});
 assert.equal(audit.verify().valid,true);
 const events=audit.entries(owner,50).map(e=>e.event);
 assert.ok(events.includes('mission.completed'));
 assert.ok(events.includes('mission.finished'));
 audit.close();
});
