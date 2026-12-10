import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {runVerifiedTool} from '../src/core.mjs';
const owner={actor:'owner',tenant:'local'},options={mode:'local-rehearsal'};
const graph={objective:'Independent reviewed sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']}]};
const req=(eventId='e',priority=1)=>({eventId,priority,graph});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-objectives-')),path=join(dir,'queue.sqlite'),stores=[];
 const reopen=()=>{const s=openObjectiveQueue(path,{...options,...opts});stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 const store=reopen();return {store,q:store.scope(owner),path,reopen};
}
test('default lock, foreign database and path rejected without overwrite',t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-foreign-queue-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const p=join(dir,'foreign.sqlite');
 assert.throws(()=>openObjectiveQueue(p),/LOCKED/);assert.throws(()=>openObjectiveQueue(':memory:',options),/INVALID_QUEUE_CONFIG/);
 const db=new DatabaseSync(p);db.exec("CREATE TABLE keep (v TEXT); INSERT INTO keep VALUES('preserved');");db.close();
 assert.throws(()=>openObjectiveQueue(p,options),/FOREIGN_QUEUE_DATABASE/);const check=new DatabaseSync(p);try{assert.equal(check.prepare('SELECT v FROM keep').get().v,'preserved');}finally{check.close();}
});
test('durable review survives reopen; explicit approval dispatches real verified workers',async t=>{
 const {q,store,reopen}=fixture(t);const r=q.submit(req());store.close();
 const next=reopen().scope(owner);assert.deepEqual(next.inspect(r.id),r);assert.equal(await next.dispatchNext(),null);
 assert.throws(()=>next.approve({...approval(r),confirmation:'yes'}),/APPROVAL_REQUIRED/);next.approve(approval(r));
 const done=await next.dispatchNext();assert.equal(done.state,'completed');assert.deepEqual(done.result.tasks.map(x=>x.receipt.output.sum),[5,30]);assert.ok(done.result.tasks.every(x=>x.threadId>0&&x.state==='verified'));assert.equal(done.result.externalActions,false);
 assert.deepEqual(reopen().scope(owner).inspect(r.id),done);assert.equal(await next.dispatchNext(),null);assert.throws(()=>next.approve(approval(r)),/INACTIVE/);
});
test('priority order and independent event deduplication persist across connections',async t=>{
 let time=1000;const {q,reopen}=fixture(t,{clock:()=>time});const low=q.submit(req('low',0));time++;const high=q.submit(req('high',2));time++;const mid=q.submit(req('mid',1));
 const q2=reopen().scope(owner);assert.equal(q2.submit(req('high',2)).id,high.id);assert.throws(()=>q2.submit(req('high',0)),/EVENT_CONFLICT/);
 for(const r of [low,high,mid])q2.approve(approval(r));
 assert.equal((await q.dispatchNext()).id,high.id);assert.equal((await q2.dispatchNext()).id,mid.id);assert.equal((await q.dispatchNext()).id,low.id);
});
test('scope isolation, event namespace and detached records',t=>{
 const {q,store}=fixture(t),r=q.submit(req());
 for(const x of [{actor:'other',tenant:'local'},{actor:'owner',tenant:'other'}]){
  const other=store.scope(x);assert.deepEqual(other.list(),[]);assert.throws(()=>other.inspect(r.id),/OBJECTIVE_DENIED/);assert.throws(()=>other.approve(approval(r)),/OBJECTIVE_DENIED/);assert.throws(()=>other.cancel(r.id),/OBJECTIVE_DENIED/);assert.notEqual(other.submit(req()).id,r.id);
 }
 r.manifest.graph.tasks[0].input.values=[999];assert.deepEqual(q.inspect(r.id).manifest.graph,graph);
});
test('fixed worker registry and dependency validation reject bad inputs before persistence',t=>{
 const {q}=fixture(t);
 const g=structuredClone(graph);g.tasks[0].tool='shell';assert.throws(()=>q.submit({...req(),graph:g}),/TOOL_DENIED/);
 const cycle=structuredClone(graph);cycle.tasks[0].dependsOn=['b'];assert.throws(()=>q.submit({...req(),graph:cycle}),/DEPENDENCY_CYCLE/);
 assert.throws(()=>q.submit({...req(),priority:3}),/INVALID_OBJECTIVE_REQUEST/);assert.deepEqual(q.list(),[]);
});
test('model or manual mission can be persisted as sequential reviewed graph without approval',t=>{
 const {q}=fixture(t);const mission={objective:graph.objective,tasks:graph.tasks.map(({dependsOn,...t})=>t)};
 const r=q.submitMission({eventId:'planned',priority:2,mission});assert.equal(r.state,'awaiting_review');assert.deepEqual(r.manifest.graph,graph);
 assert.throws(()=>q.submitMission({eventId:'bad',priority:2,mission,approved:true}),/INVALID_OBJECTIVE_REQUEST/);
});
test('two connections claim at most two active jobs across scopes',async t=>{
 const {q,reopen}=fixture(t);const q2=reopen().scope(owner),other=reopen().scope({actor:'other',tenant:'local'});
 for(const [x,e] of [[q,'a'],[q2,'b'],[other,'c']])x.approve(approval(x.submit(req(e))));
 const a=q.dispatchNext(),b=q2.dispatchNext();
 try{await assert.rejects(other.dispatchNext(),/OBJECTIVE_QUEUE_BUSY/);}finally{await Promise.all([a,b]);}
 assert.equal((await other.dispatchNext()).state,'completed');assert.equal(q.list().filter(r=>r.state==='completed').length,2);
});
test('expired approvals and clock rollback across process reopen fail closed',async t=>{
 let time=1000;const {q,store,reopen}=fixture(t,{clock:()=>time});const r=q.submit(req());q.approve(approval(r));time+=300000;
 assert.equal(await q.dispatchNext(),null);assert.equal(q.inspect(r.id).state,'expired');store.close();time--;
 assert.throws(()=>reopen().scope(owner).list(),/INVALID_CLOCK/);
});
test('cancelled reviews remain terminal and cannot be requeued',async t=>{
 const {q,reopen}=fixture(t);const r=q.submit(req());q.approve(approval(r));q.cancel(r.id);
 const second=reopen().scope(owner);assert.equal(second.submit(req()).state,'cancelled');assert.equal(await second.dispatchNext(),null);assert.throws(()=>second.approve(approval(r)),/INACTIVE/);
 // A pre-claim cancellation never started a worker, so it is confirmed at once.
 const ledger=second.cancellation(r.id);
 assert.equal(ledger.state,'acknowledged');
 assert.equal(typeof ledger.acknowledgedAt,'number');
});
test('actual abrupt process exit after claim leaves durable interruption, never automatic retry',async t=>{
 let time=1000;const {q,path}=fixture(t,{clock:()=>time});const r=q.submit(req());q.approve(approval(r));
 const script="import {openObjectiveQueue} from "+JSON.stringify(new URL('../src/objective-queue.mjs',import.meta.url).href)+";const s=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});s.scope({actor:'owner',tenant:'local'}).dispatchNext();process.exit(0);";
 const p=spawnSync(process.execPath,['--input-type=module','-e',script,path],{encoding:'utf8',timeout:10000});assert.equal(p.status,0,p.stderr);
 assert.equal(q.inspect(r.id).state,'running');assert.deepEqual(q.recoverExpired(),{interrupted:0,retried:0});time+=60000;
 assert.equal(q.inspect(r.id).state,'running');assert.deepEqual(q.recoverExpired(),{interrupted:1,retried:0});assert.equal(q.inspect(r.id).state,'interrupted');assert.equal(await q.dispatchNext(),null);assert.equal(q.submit(req()).state,'interrupted');
});
test('expired live claim retains its slot until the worker settles',async t=>{
 let time=1000;const {q,reopen}=fixture(t,{clock:()=>time});const r=q.submit(req());q.approve(approval(r));const pending=q.dispatchNext();
 time+=60000;assert.equal(reopen().scope(owner).recoverExpired().interrupted,0);assert.equal(q.inspect(r.id).state,'running');const done=await pending;assert.equal(done.state,'interrupted');assert.equal(done.result,null);
});
test('bounded retention preserves terminal event tombstones',t=>{
 const {q}=fixture(t);
 for(let i=0;i<32;i++)q.cancel(q.submit(req('e'+i)).id);
 assert.throws(()=>q.submit(req('extra')),/OBJECTIVE_QUEUE_CAPACITY/);assert.equal(q.submit(req('e0')).state,'cancelled');
});

test('completed state requires evidence on every durable read, including replay', async t => {
 const {q, path, reopen} = fixture(t);
 const record = q.submit(req());
 q.approve(approval(record));
 await q.dispatchNext();
 const db = new DatabaseSync(path);
 try {
  db.prepare('UPDATE objectives SET result=NULL WHERE id=?').run(record.id);
  const reader = reopen().scope(owner);
  for (const read of [() => reader.inspect(record.id), () => reader.list(), () => reader.submit(req())]) {
   assert.throws(read, /QUEUE_RESULT_INTEGRITY/);
  }
 } finally { db.close(); }
});

test('durable reads verify each reviewed task even with consistent result digests', async t => {
 const {createHash} = await import('node:crypto');
 const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const {q, path, reopen} = fixture(t);
 const record = q.submit(req());
 q.approve(approval(record));
 const completed = await q.dispatchNext();
 const db = new DatabaseSync(path);
 const update = db.prepare('UPDATE objectives SET result=? WHERE id=?');
 try {
  const reader = reopen().scope(owner);
  for (const mutate of [
   body => { body.tasks[0].receipt.output.sum++; body.tasks[0].receipt.outputHash = digest(body.tasks[0].receipt.output); },
   body => { body.tasks[1] = body.tasks[0]; },
   body => { body.tasks.pop(); },
   body => { body.graphHash = '0'.repeat(64); },
   body => { body.externalActions = true; },
   body => { body.tasks[0].receipt = null; }
  ]) {
   const {resultHash, ...body} = structuredClone(completed.result);
   mutate(body);
   update.run(JSON.stringify({...body, resultHash: digest(body)}), record.id);
   assert.throws(() => reader.inspect(record.id), /QUEUE_RESULT_INTEGRITY/);
  }
  update.run(JSON.stringify(completed.result), record.id);
  assert.deepEqual(reader.inspect(record.id), completed);
  db.prepare("UPDATE objectives SET state='interrupted' WHERE id=?").run(record.id);
  assert.throws(() => reader.inspect(record.id), /QUEUE_RESULT_INTEGRITY/);
 } finally { db.close(); }
});


test('running cancellation drains the local worker before reuse and survives reopen', async t => {
 const {q,store,reopen} = fixture(t);
 const second = reopen().scope(owner);
 const records = ['first','second','replacement'].map((id,i) => q.submit(req(id,2-i)));
 for (const record of records) q.approve(approval(record));
 const first = q.dispatchNext(), other = second.dispatchNext();
 const id = records[0].id;
 const foreign = store.scope({actor:'other',tenant:'local'});
 await assert.rejects(foreign.cancelRunning(id), /OBJECTIVE_DENIED/);
 await assert.rejects(second.cancelRunning(id), /NOT_RUNNING_HERE/);
 const stopped = q.cancelRunning(id);
 assert.equal(q.inspect(id).state,'running');
 await assert.rejects(q.dispatchNext(), /QUEUE_BUSY/);
 assert.equal((await stopped).state,'cancelled');
 assert.equal((await first).result,null);
 assert.equal((await second.dispatchNext()).id,records[2].id);
 await other;
 assert.equal(reopen().scope(owner).inspect(id).state,'cancelled');
});

test('paused dispatch process retains capacity until observed process exit', {skip: process.platform === 'win32',timeout:15000}, async t => {
 let time=1000;
 const {q,path}=fixture(t,{clock:()=>time});
 const review=q.submit(req());
 q.approve(approval(review));
 const moduleUrl=new URL('../src/objective-queue.mjs',import.meta.url).href;
 const script=`
  import {writeSync} from 'node:fs';
  import {openObjectiveQueue} from ${JSON.stringify(moduleUrl)};
  const db=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});
  const queue=db.scope({actor:'owner',tenant:'local'});
  const pending=queue.dispatchNext();
  if(queue.inspect(process.argv[2]).state!=='running')process.exit(2);
  writeSync(1,'claimed');
  process.kill(process.pid,'SIGSTOP');
  await pending;
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',script,path,review.id],{stdio:['ignore','pipe','inherit']});
 const exited=once(child,'exit');
 try {
  await Promise.race([once(child.stdout,'data'),exited.then(()=>{throw Error('child exited before claim');})]);
  time+=60000;
  assert.equal(q.recoverExpired().interrupted,0);
  assert.equal(q.inspect(review.id).state,'running');
 } finally {child.kill('SIGKILL');await exited;}
 assert.equal(q.recoverExpired().interrupted,1);
 assert.equal(q.inspect(review.id).state,'interrupted');
 assert.equal(await q.dispatchNext(),null);
});

test('cross-store durable cancellation is scoped, idempotent and retains capacity until cleanup',async t=>{
 const {q,reopen,store}=fixture(t),reader=reopen().scope(owner),other=store.scope({actor:'other',tenant:'local'});
 const a=q.submit(req('cancel-a',2)),b=q.submit(req('keep-b',1)),c=other.submit(req('next-c'));
 q.approve(approval(a));q.approve(approval(b));other.approve(approval(c));
 const first=q.dispatchNext(),second=q.dispatchNext();
 try{
  assert.throws(()=>other.requestCancellation(a.id),/OBJECTIVE_DENIED/);
  const requested=reader.requestCancellation(a.id);
  assert.equal(requested.state,'running');assert.equal(requested.error,'CANCEL_REQUESTED');
  assert.deepEqual(reader.requestCancellation(a.id),requested);
  assert.equal(reopen().scope(owner).inspect(a.id).error,'CANCEL_REQUESTED');
  await assert.rejects(other.dispatchNext(),/OBJECTIVE_QUEUE_BUSY/);
  const done=await first;
  assert.equal(done.state,'cancelled');assert.equal(done.error,'CANCELLED');
  assert.equal(done.result,null);assert.equal(done.leaseUntil,null);
  assert.equal(reader.submit(req('cancel-a',2)).state,'cancelled');
  assert.throws(()=>reader.requestCancellation(a.id),/INACTIVE/);
  assert.equal((await other.dispatchNext()).state,'completed');
 }finally{await Promise.all([first,second]);}
 assert.equal((await second).state,'completed');
});
test('cancellation request after abrupt dispatcher death recovers as interruption',async t=>{
 let time=1000;const {q,path}=fixture(t,{clock:()=>time});const r=q.submit(req());q.approve(approval(r));
 const script="import {openObjectiveQueue} from "+JSON.stringify(new URL('../src/objective-queue.mjs',import.meta.url).href)+";const s=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});s.scope({actor:'owner',tenant:'local'}).dispatchNext();process.exit(0);";
 const p=spawnSync(process.execPath,['--input-type=module','-e',script,path],{encoding:'utf8',timeout:10000});assert.equal(p.status,0,p.stderr);
 assert.equal(q.requestCancellation(r.id).error,'CANCEL_REQUESTED');
 assert.equal(q.recoverExpired().interrupted,0);time+=60000;
 assert.equal(q.recoverExpired().interrupted,1);assert.equal(q.inspect(r.id).state,'interrupted');
 assert.equal(q.inspect(r.id).result,null);assert.equal(await q.dispatchNext(),null);
});

test('durable cancellation ledger records the request before the worker settles and acknowledges it after',async t=>{
 const {q,reopen}=fixture(t);
 const reader=reopen().scope(owner);
 const record=q.submit(req('ledger',2));q.approve(approval(record));
 const pending=q.dispatchNext();
 assert.equal(reader.cancellation(record.id),null);
 reader.requestCancellation(record.id);
 const requested=reader.cancellation(record.id);
 assert.equal(requested.state,'requested');assert.equal(requested.acknowledgedAt,null);
 assert.equal(requested.id,record.id);
 assert.deepEqual(reader.listCancellations().map(c=>c.id),[record.id]);
 const done=await pending;
 assert.equal(done.state,'cancelled');assert.equal(done.error,'CANCELLED');
 const acknowledged=reader.cancellation(record.id);
 assert.equal(acknowledged.state,'acknowledged');
 assert.equal(Number.isSafeInteger(acknowledged.acknowledgedAt),true);
 assert.ok(acknowledged.acknowledgedAt>=requested.requestedAt);
 assert.deepEqual(reader.listCancellations(),[acknowledged]);
});

test('a cancellation request against a lost dispatcher is abandoned, never acknowledged',async t=>{
 let time=1000;const {q,path}=fixture(t,{clock:()=>time});const r=q.submit(req());q.approve(approval(r));
 const script="import {openObjectiveQueue} from "+JSON.stringify(new URL('../src/objective-queue.mjs',import.meta.url).href)+";const s=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});s.scope({actor:'owner',tenant:'local'}).dispatchNext();process.exit(0);";
 const p=spawnSync(process.execPath,['--input-type=module','-e',script,path],{encoding:'utf8',timeout:10000});assert.equal(p.status,0,p.stderr);
 q.requestCancellation(r.id);
 assert.equal(q.cancellation(r.id).state,'requested');
 time+=60000;
 assert.equal(q.recoverExpired().interrupted,1);
 const abandoned=q.cancellation(r.id);
 assert.equal(abandoned.state,'abandoned');assert.equal(abandoned.acknowledgedAt,null);
 assert.equal(q.inspect(r.id).state,'interrupted');
});

test('a cancellation requested from another process stops the remote worker and is acknowledged there',{skip: process.platform === 'win32',timeout:30000},async t=>{
 let time=1000;
 const {q,path,reopen}=fixture(t,{clock:()=>time});
 const record=q.submit(req('remote',2));q.approve(approval(record));
 const moduleUrl=new URL('../src/objective-queue.mjs',import.meta.url).href;
 const script=`
  import {writeSync} from 'node:fs';
  import {openObjectiveQueue} from ${JSON.stringify(moduleUrl)};
  const db=openObjectiveQueue(process.argv[1],{mode:'local-rehearsal',clock:()=>1000});
  const queue=db.scope({actor:'owner',tenant:'local'});
  const pending=queue.dispatchNext();
  if(queue.inspect(process.argv[2]).state!=='running')process.exit(2);
  writeSync(1,'claimed');
  process.kill(process.pid,'SIGSTOP');
  const done=await pending;
  writeSync(1,'|state:'+done.state);
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',script,path,record.id],{stdio:['ignore','pipe','inherit']});
 const exited=once(child,'exit');
 let output='';
 child.stdout.on('data',chunk=>{output+=chunk;});
 try{
  await Promise.race([once(child.stdout,'data').then(()=>true),exited.then(()=>{throw Error('child exited before claiming');})]);
  // The remote process holds the claim. The request is durable but unacknowledged.
  q.requestCancellation(record.id);
  assert.equal(q.cancellation(record.id).state,'requested');
  assert.equal(q.inspect(record.id).state,'running');
  assert.equal(q.cancellation(record.id).acknowledgedAt,null);
  child.kill('SIGCONT');
  await exited;
  assert.match(output,/state:cancelled/);
  const finished=reopen().scope(owner);
  assert.equal(finished.inspect(record.id).state,'cancelled');
  assert.equal(finished.inspect(record.id).result,null);
  assert.equal(finished.cancellation(record.id).state,'acknowledged');
 }finally{child.kill('SIGKILL');await exited;}
});

test('creation order lists records by insertion, so a clock tie cannot reorder runs',t=>{
 const {q,reopen}=fixture(t,{clock:()=>1000});
 const first=q.submit(req('first',1)),second=q.submit(req('second',2)),third=q.submit(req('third',0));
 // Every record shares one creation timestamp, so the priority order used by
 // list() cannot identify the newest record.
 assert.deepEqual(q.list().map(r=>r.id),[second.id,first.id,third.id]);
 const creation=q.listByCreation();
 assert.deepEqual(creation.map(r=>r.id),[first.id,second.id,third.id]);
 assert.deepEqual(creation.map(r=>r.creationSequence),creation.map((r,i)=>r.creationSequence).sort((a,b)=>a-b));
 assert.equal(creation[0].creationSequence<creation[1].creationSequence,true);
 assert.equal(creation[1].creationSequence<creation[2].creationSequence,true);
 // The order survives a reopen, because it is the row's own insertion order.
 assert.deepEqual(reopen().scope(owner).listByCreation().map(r=>r.id),[first.id,second.id,third.id]);
});
test('older queues migrate forward without losing objectives',t=>{
 const {q,store,path,reopen}=fixture(t);
 const record=q.submit(req('migrate',1));
 store.close();
 const raw=new DatabaseSync(path);
 try{
  raw.exec('DROP TABLE cancellations; DROP TABLE task_checkpoints; PRAGMA user_version=1;');
 }finally{raw.close();}
 const upgraded=reopen().scope(owner);
 assert.equal(upgraded.inspect(record.id).id,record.id);
 assert.equal(upgraded.cancellation(record.id),null);
 assert.equal(upgraded.listCancellations().length,0);
 assert.deepEqual(upgraded.checkpoints(record.id),[]);
 const version=new DatabaseSync(path).prepare('PRAGMA user_version').get().user_version;
 // The queue has migrated forward to the schema that carries its own
 // approval and dispatch timestamps, so it can report its own latency.
 assert.equal(version,6);
 const columns=new DatabaseSync(path).prepare('PRAGMA table_info(objectives)').all().map(c=>c.name);
 assert.ok(columns.includes('approved_at'));
 assert.ok(columns.includes('dispatched_at'));
});

test('a renewed lease keeps a live claim alive past its original deadline',t=>{
 let time=1000;
 const {q,reopen}=fixture(t,{clock:()=>time});
 const record=q.submit(req('renew',1));
 q.approve(approval(record));
 const claim=q.claimNext();
 assert.equal(claim.id,record.id);
 assert.equal(claim.attempts,1);
 // The lease is renewed by its holder, so the claim outlives one period.
 time+=50000;
 const renewed=q.renewLease({id:claim.id,token:claim.token});
 assert.equal(renewed.leaseUntil,time+60000);
 time+=50000;
 assert.equal(reopen().scope(owner).recoverExpired().interrupted,0);
 assert.equal(q.inspect(record.id).state,'running');
 // A claim that was taken over cannot renew.
 assert.throws(()=>q.renewLease({id:claim.id,token:'someone-else'}),/CLAIM_NOT_OWNED/);
});
test('a retryable failure before any work is retried, a terminal failure is dead-lettered',t=>{
 let time=1000;
 const {q}=fixture(t,{clock:()=>time,random:()=>0.5});
 const record=q.submit(req('fail',1));
 q.approve(approval(record));
 const claim=q.claimNext();
 // A transient failure before any task was verified may run again.
 const retry=q.failAttempt({id:claim.id,token:claim.token,error:'WORKER_TRANSIENT'});
 assert.equal(retry.retry,true);
 assert.equal(retry.state,'approved');
 assert.equal(q.inspect(record.id).state,'approved');
 // The retry is not claimable until its backoff has elapsed.
 assert.equal(q.claimNext(),null);
 time=retry.nextAttemptAt;
 const second=q.claimNext();
 assert.equal(second.id,record.id);
 assert.equal(second.attempts,2);
 assert.equal(second.fence,2);
 // A governance refusal is never retried.
 const dead=q.failAttempt({id:second.id,token:second.token,error:'POLICY_DENIED'});
 assert.equal(dead.retry,false);
 assert.equal(dead.reason,'TERMINAL_FAILURE');
 assert.equal(q.inspect(record.id).state,'failed');
 assert.equal(q.deadLetters()[0].error,'TERMINAL_FAILURE');
 assert.equal(q.deadLetters()[0].attempts,2);
});
test('a failure after partial work is never retried, because the work is ambiguous',t=>{
 const {q}=fixture(t);
 const record=q.submit(req('partial',1));
 q.approve(approval(record));
 const claim=q.claimNext();
 // A verified checkpoint means a task really ran. The receipt is produced by
 // the registry itself, so the checkpoint is evidence and not a hand-written
 // claim about work that happened.
 const receipt=runVerifiedTool('math.sum',{values:[2,3]},'a');
 q.recordCheckpoint({id:claim.id,token:claim.token,taskId:'a',receipt,threadId:1});
 const dead=q.failAttempt({id:claim.id,token:claim.token,error:'WORKER_TRANSIENT'});
 assert.equal(dead.retry,false);
 assert.equal(dead.reason,'PARTIAL_WORK_NOT_RETRYABLE');
 assert.equal(q.deadLetters()[0].error,'PARTIAL_WORK_NOT_RETRYABLE');
});
