import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {objectiveAdapter,runScheduler} from '../src/mission-scheduler.mjs';
import {classifyFailure,backoffMs,retryDecision,validateRetryPolicy} from '../src/retry-policy.mjs';

const owner={actor:'owner',tenant:'local'};
const graph={objective:'Reviewed sums',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[10,20]},dependsOn:['a']}]};
const req=(eventId='e',priority=1)=>({eventId,priority,graph});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});

function fixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-scheduler-')),path=join(dir,'scheduler.sqlite');
 const stores=[];
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 const open=()=>{const s=openDurableScheduler(path,{mode:'local-rehearsal',...opts});stores.push(s);return s;};
 return {dir,path,open};
}
function queueFixture(t,opts={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-sched-queue-')),path=join(dir,'queue.sqlite');
 const stores=[];
 t.after(()=>{for(const s of stores)s.close();rmSync(dir,{recursive:true,force:true});});
 const open=()=>{const s=openObjectiveQueue(path,{mode:'local-rehearsal',...opts});stores.push(s);return s;};
 return {path,open,scope:()=>open().scope(owner)};
}

test('failure classification separates a transient attempt from a refusal',()=>{
 assert.equal(classifyFailure('WORKER_CRASHED'),'retryable');
 assert.equal(classifyFailure('IO_TRANSIENT'),'retryable');
 assert.equal(classifyFailure('POLICY_DENIED'),'terminal');
 assert.equal(classifyFailure('RECEIPT_MISMATCH'),'terminal');
 assert.throws(()=>classifyFailure(''),/INVALID_FAILURE_CODE/);
 assert.throws(()=>validateRetryPolicy({maxAttempts:0,baseDelayMs:1,maxDelayMs:2,jitter:0.1}),/INVALID_RETRY_POLICY/);
 assert.throws(()=>validateRetryPolicy({maxAttempts:1,baseDelayMs:1,maxDelayMs:2,jitter:2}),/INVALID_RETRY_POLICY/);
});
test('backoff grows exponentially, is capped and stays inside the jitter band',()=>{
 const p={maxAttempts:5,baseDelayMs:1000,maxDelayMs:4000,jitter:0.2};
 assert.equal(backoffMs(1,p,()=>0.5),1000);
 assert.equal(backoffMs(2,p,()=>0.5),2000);
 assert.equal(backoffMs(3,p,()=>0.5),4000);
 assert.equal(backoffMs(4,p,()=>0.5),4000);
 assert.ok(backoffMs(1,p,()=>0)<=1200&&backoffMs(1,p,()=>1)>=800);
 assert.equal(retryDecision(1,'WORKER_CRASHED',p,()=>0.5).retry,true);
 assert.equal(retryDecision(5,'WORKER_CRASHED',p,()=>0.5).reason,'RETRY_BUDGET_EXHAUSTED');
 assert.equal(retryDecision(1,'POLICY_DENIED',p,()=>0.5).reason,'TERMINAL_FAILURE');
});
test('a fenced claim cannot be renewed or settled after it was taken over',t=>{
 let time=1000;
 const {open}=fixture(t,{clock:()=>time});
 const s=open();
 const first=s.claim('objectives','a');
 assert.equal(first.fence,1);
 // A live lease is exclusive: a second claim is refused, not silently taken.
 assert.throws(()=>s.claim('objectives','a'),/WORK_ITEM_ALREADY_LEASED/);
 time+=60001;
 assert.equal(s.recoverExpired().recovered,1);
 const second=s.claim('objectives','a');
 assert.equal(second.fence,2);
 // The previous holder is fenced out: it can neither renew nor settle.
 assert.throws(()=>s.renew(first),/SCHEDULER_CLAIM_LOST/);
 assert.throws(()=>s.settle(first,'completed',{}),/SCHEDULER_CLAIM_LOST/);
 assert.equal(s.renew(second)>0,true);
});
test('a retryable failure is scheduled with backoff and a terminal failure is dead-lettered',t=>{
 let time=1000;
 const {open}=fixture(t,{clock:()=>time,random:()=>0.5});
 const s=open();
 const claim=s.claim('objectives','a');
 const decision=s.settle(claim,'failed',{error:'WORKER_CRASHED'});
 assert.equal(decision.state,'pending');
 assert.equal(decision.retry,true);
 assert.ok(decision.nextAttemptAt>time);
 assert.equal(s.status().counts.dead,0);
 // A claim before the backoff elapses is refused.
 assert.throws(()=>s.claim('objectives','a'),/WORK_ITEM_NOT_YET_DUE/);
 time=decision.nextAttemptAt;
 const again=s.claim('objectives','a');
 assert.equal(again.fence,2);
 assert.equal(s.settle(again,'failed',{error:'POLICY_DENIED'}).reason,'TERMINAL_FAILURE');
 assert.equal(s.status().counts.dead,1);
 assert.equal(s.deadLetters()[0].last_error,'POLICY_DENIED');
 assert.throws(()=>s.claim('objectives','a'),/WORK_ITEM_DEAD_LETTERED/);
});
test('the retry budget is finite and the last attempt dead-letters the work',t=>{
 let time=1000;
 const {open}=fixture(t,{clock:()=>time,random:()=>0.5});
 const s=open();
 for(let attempt=1;attempt<=3;attempt++){
  const claim=s.claim('objectives','a');
  const decision=s.settle(claim,'failed',{error:'WORKER_CRASHED'});
  if(attempt<3){assert.equal(decision.retry,true);time=decision.nextAttemptAt;}
  else assert.equal(decision.reason,'RETRY_BUDGET_EXHAUSTED');
 }
 assert.equal(s.status().counts.dead,1);
});
test('an interrupted claim is never auto-retried, because the work is ambiguous',t=>{
 const {open}=fixture(t);
 const s=open();
 const claim=s.claim('objectives','a');
 const decision=s.settle(claim,'interrupted',{error:'WORKER_CRASHED'});
 assert.equal(decision.state,'dead');
 assert.equal(decision.reason,'AMBIGUOUS_INTERRUPTION');
 assert.equal(s.status().counts.pending,0);
});
test('the scheduler event log is hash chained and detects tampering',t=>{
 const {path,open}=fixture(t);
 const s=open();
 const claim=s.claim('objectives','a');
 s.settle(claim,'completed',{});
 assert.equal(s.verify().valid,true);
 const db=new DatabaseSync(path);
 try{
  // The append-only trigger refuses a rewrite of history.
  assert.throws(()=>db.prepare("UPDATE scheduler_events SET kind='tampered' WHERE seq=1").run(),/SCHEDULER_APPEND_ONLY/);
  assert.throws(()=>db.prepare('DELETE FROM scheduler_events WHERE seq=1').run(),/SCHEDULER_APPEND_ONLY/);
 }finally{db.close();}
});
test('an expired lease is recovered and the previous holder is fenced out',t=>{
 let time=1000;
 const {open}=fixture(t,{clock:()=>time});
 const s=open();
 const claim=s.claim('objectives','a');
 time+=60001;
 assert.equal(s.recoverExpired().recovered,1);
 assert.equal(s.status().counts.pending,1);
 const next=s.claim('objectives','a');
 assert.equal(next.fence,2);
 assert.throws(()=>s.renew(claim),/SCHEDULER_CLAIM_LOST/);
 assert.throws(()=>s.settle(claim,'completed',{}),/SCHEDULER_CLAIM_LOST/);
});
test('the shared scheduler drives an approved objective to completion',async t=>{
 const {open,scope}=queueFixture(t);
 const {open:openScheduler}=fixture(t);
 const q=scope();
 const record=q.submit(req());
 q.approve(approval(record));
 const scheduler=openScheduler();
 const adapter=objectiveAdapter('objectives',q);
 const results=await runScheduler(scheduler,[adapter]);
 assert.equal(results.length,1);
 assert.equal(results[0].decision.state,'settled');
 assert.equal(q.inspect(record.id).state,'completed');
 assert.equal(scheduler.status().counts.settled,1);
 assert.equal(scheduler.verify().valid,true);
});
test('the scheduler admits only approved work and never approves on its own',async t=>{
 const {open,scope}=queueFixture(t);
 const {open:openScheduler}=fixture(t);
 const q=scope();
 const record=q.submit(req());
 const scheduler=openScheduler();
 const results=await runScheduler(scheduler,[objectiveAdapter('objectives',q)]);
 assert.equal(results.length,0);
 // The objective is still awaiting a human review.
 assert.equal(q.inspect(record.id).state,'awaiting_review');
 assert.equal(scheduler.status().counts.pending,0);
});
test('a work item that fails retryably is scheduled for a later attempt, not dead-lettered',async t=>{
 const {open,scope}=queueFixture(t);
 const {open:openScheduler}=fixture(t);
 const q=scope();
 const record=q.submit(req());
 q.approve(approval(record));
 const scheduler=openScheduler();
 const adapter={
  kind:'objectives',
  ready:()=>[{id:record.id,priority:1,reviewHash:record.reviewHash}],
  claim:(id)=>({id}),
  execute:async()=>({outcome:'failed',error:'WORKER_CRASHED'})
 };
 const results=await runScheduler(scheduler,[adapter],{maxRounds:5});
 assert.ok(results.length>=1);
 // The failure was classified as retryable, so the work waits for its backoff
 // instead of being written off.
 assert.equal(scheduler.status().counts.dead,0);
 assert.equal(scheduler.status().counts.pending,1);
 assert.equal(scheduler.status().due,0);
 assert.equal(scheduler.deadLetters().length,0);
 const events=scheduler.events(20).map(e=>e.kind);
 assert.ok(events.includes('retry_scheduled'));
});
