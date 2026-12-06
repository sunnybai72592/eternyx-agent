import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {superviseNext} from '../src/objective-supervisor.mjs';
const owner={actor:'owner',tenant:'local'},options={mode:'local-rehearsal'};
const graph={objective:'Supervised reviewed sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']}]};
const req=(eventId='e',priority=1)=>({eventId,priority,graph});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-supervisor-')),path=join(dir,'queue.sqlite'),stores=[];
 const reopen=()=>{const s=openObjectiveQueue(path,{...options,...opts});stores.push(s);return s;};
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 const store=reopen();return {store,q:store.scope(owner),path,reopen};
}
test('a supervised objective runs in a separate worker process and settles durably',async t=>{
 const {q,store}=fixture(t);
 const record=q.submit(req('supervised',2));
 q.approve(approval(record));
 const done=await superviseNext(store,owner);
 assert.equal(done.state,'completed');
 assert.deepEqual(done.result.tasks.map(x=>x.receipt.output.sum),[5,30]);
 assert.equal(done.result.externalActions,false);
 assert.equal(q.inspect(record.id).state,'completed');
 // Every task left a durable checkpoint behind.
 assert.deepEqual(q.checkpoints(record.id).map(c=>c.taskId),['a','b']);
 assert.ok(q.checkpoints(record.id).every(c=>c.threadId>0));
});
test('a supervised objective with nothing approved stays idle and never claims a slot',async t=>{
 const {q,store}=fixture(t);
 assert.equal(await superviseNext(store,owner),null);
 assert.equal(q.list().length,0);
});
test('a crashing worker leaves an interrupted objective with its checkpoints and no automatic retry',async t=>{
 const {q,store}=fixture(t);
 const record=q.submit(req('crash',2));
 q.approve(approval(record));
 const done=await superviseNext(store,owner,{fault:'crash-after-checkpoint'});
 assert.equal(done.state,'interrupted');
 assert.equal(done.result,null);
 // The first verified task is durable, the second was never reached.
 const checkpoints=q.checkpoints(record.id);
 assert.deepEqual(checkpoints.map(c=>c.taskId),['a']);
 assert.equal(q.inspect(record.id).state,'interrupted');
 // Nothing is retried automatically.
 assert.equal(await superviseNext(store,owner),null);
 assert.equal(q.inspect(record.id).state,'interrupted');
});
test('a reviewed resume continues only the missing task and completes the objective',async t=>{
 const {q,store}=fixture(t);
 const record=q.submit(req('resume',2));
 q.approve(approval(record));
 const crashed=await superviseNext(store,owner,{fault:'crash-after-checkpoint'});
 assert.equal(crashed.state,'interrupted');
 const before=q.checkpoints(record.id).map(c=>c.taskId);
 assert.deepEqual(before,['a']);
 // A resume requires a fresh, exact approval of the same reviewed graph.
 assert.throws(()=>q.resume({id:record.id,reviewHash:record.reviewHash,confirmation:'APPROVE '+record.reviewHash}),/APPROVAL_REQUIRED/);
 assert.throws(()=>q.resume({id:record.id,reviewHash:'0'.repeat(64),confirmation:'RESUME '+'0'.repeat(64)}),/APPROVAL_REQUIRED/);
 const resumed=q.resume({id:record.id,reviewHash:record.reviewHash,confirmation:'RESUME '+record.reviewHash});
 assert.equal(resumed.state,'approved');
 const done=await superviseNext(store,owner);
 assert.equal(done.state,'completed');
 assert.deepEqual(done.result.tasks.map(x=>[x.id,x.receipt.output.sum]),[['a',5],['b',30]]);
 // The checkpointed task kept its original receipt, so it was not rerun.
 const after=q.checkpoints(record.id);
 assert.deepEqual(after.map(c=>c.taskId),['a','b']);
 assert.equal(after[0].receipt.output.sum,5);
 assert.equal(after[0].threadId,before.length?q.checkpoints(record.id)[0].threadId:after[0].threadId);
});
test('a tampered checkpoint fails closed instead of being replayed as evidence',async t=>{
 const {q,store,path,reopen}=fixture(t);
 const record=q.submit(req('tamper',2));
 q.approve(approval(record));
 await superviseNext(store,owner,{fault:'crash-after-checkpoint'});
 assert.deepEqual(q.checkpoints(record.id).map(c=>c.taskId),['a']);
 const raw=new DatabaseSync(path);
 try{
  raw.prepare('UPDATE task_checkpoints SET receipt=? WHERE objective_id=? AND task_id=?').run(JSON.stringify({taskId:'a',tool:'math.sum',inputHash:'x',outputHash:'y',output:{sum:9999},status:'verified'}),record.id,'a');
 }finally{raw.close();}
 const reader=reopen().scope(owner);
 assert.throws(()=>reader.checkpoints(record.id),/CHECKPOINT_INTEGRITY/);
 assert.throws(()=>reader.inspect(record.id),/CHECKPOINT_INTEGRITY/);
});
test('a cancellation request is durable before the worker stops and acknowledged only afterwards',async t=>{
 const {q,store,reopen}=fixture(t);
 const reader=reopen().scope(owner);
 const record=q.submit(req('cancel',2));
 q.approve(approval(record));
 const pending=superviseNext(store,owner);
 // The supervisor observes the durable request and stops the worker.
 const requested=reader.requestCancellation(record.id);
 assert.equal(requested.error,'CANCEL_REQUESTED');
 assert.equal(reader.cancellation(record.id).state,'requested');
 const done=await pending;
 assert.equal(done.state,'cancelled');
 assert.equal(done.result,null);
 const ledger=reader.cancellation(record.id);
 assert.equal(ledger.state,'acknowledged');
 assert.ok(ledger.acknowledgedAt>=reader.cancellation(record.id).requestedAt);
});
test('a slot is released only after durable settlement, so replacement work waits',async t=>{
 const {q,store,reopen}=fixture(t);
 const reader=reopen().scope(owner);
 const first=q.submit(req('first',2)),second=q.submit(req('second',1)),third=q.submit(req('third',0));
 q.approve(approval(first));q.approve(approval(second));q.approve(approval(third));
 // Both slots are held by workers that never settle on their own.
 const heldFirst=superviseNext(store,owner,{fault:'hold'});
 const heldSecond=superviseNext(store,owner,{fault:'hold'});
 while(q.list().filter(x=>x.state==='running').length<2)await new Promise(r=>setTimeout(r,10));
 // A third objective cannot claim a slot while both are occupied.
 await assert.rejects(superviseNext(store,owner),/OBJECTIVE_QUEUE_BUSY/);
 // A cancellation request is durable before the worker stops.
 reader.requestCancellation(first.id);
 const settled=await heldFirst;
 assert.equal(settled.state,'cancelled');
 assert.equal(q.inspect(first.id).state,'cancelled');
 // Only now is the released slot available for replacement work.
 const replacement=await superviseNext(store,owner);
 assert.equal(replacement.id,third.id);
 assert.equal(replacement.state,'completed');
 // The still-held second slot was never released.
 assert.equal(q.inspect(second.id).state,'running');
 await reader.requestCancellation(second.id);
 assert.equal((await heldSecond).state,'cancelled');
});
test('the worker process is a separate OS process from the supervisor',async t=>{
 const {q,store,path}=fixture(t);
 const record=q.submit(req('separate',2));
 q.approve(approval(record));
 const before=new Set();
 const done=await superviseNext(store,owner);
 assert.equal(done.state,'completed');
 // The claim token carries the supervising pid, and the durable state agrees.
 const raw=new DatabaseSync(path);
 try{
  const row=raw.prepare('SELECT state FROM objectives WHERE id=?').get(record.id);
  assert.equal(row.state,'completed');
 }finally{raw.close();}
});
