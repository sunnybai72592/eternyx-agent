import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPreviewMuse} from '../src/preview-muse.mjs';

function scratch(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-preview-muse-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}
function open(t,reply,{threads=true,memory=true}={}){
 const dir=scratch(t);
 const muse=openPreviewMuse({
  threadsPath:threads?join(dir,'threads.sqlite'):null,
  memoryPath:memory?join(dir,'memory.sqlite'):null,
  plannerAdapter:{generate:async()=>reply}
 });
 t.after(()=>muse.close());
 return muse;
}
const SCOPE={actor:'acct-a',tenant:'preview'};
const OTHER={actor:'acct-b',tenant:'preview'};

const SUM_PLAN=JSON.stringify({
 objective:'Add 12 and 25',
 steps:[
  {id:'s1',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[12,25]}},
  {id:'s2',kind:'respond',title:'Answer',text:'The total is 37.'}
 ]
});
const APPROVAL_PLAN=JSON.stringify({
 objective:'Delete the record',
 steps:[
  {id:'s1',kind:'approval',title:'Confirm',question:'Delete the record?',risk:'high'},
  {id:'s2',kind:'respond',title:'Answer',text:'Deleted.'}
 ]
});

test('the preview agent runs a goal to a verified outcome',async t=>{
  const muse=open(t,SUM_PLAN);
  const run=await muse.goal(SCOPE,'Add 12 and 25');
  assert.equal(run.state,'done');
  assert.equal(run.verdict,'verified');
  assert.equal(run.text,'The total is 37.');
  assert.equal(run.thread.status,'done');
  assert.equal(run.thread.verdict,'verified');
  assert.equal(run.thread.evidence.length,1);
  assert.equal(run.thread.evidence[0].tool,'math.sum');
  assert.equal(run.thread.evidence[0].status,'verified');
  assert.ok(run.thread.evidence[0].outputHash);
  assert.ok(run.thread.plan.digest);
});

test('the preview agent asks before a step that needs a decision',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 assert.equal(run.state,'waiting');
 assert.ok(run.approvalId);
 assert.equal(run.question,'Delete the record?');
 assert.equal(run.risk,'high');
 assert.equal(run.thread.status,'waiting');
 assert.equal(run.thread.evidence.length,0);
});

test('the preview agent refuses a confirmation that is not exact',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 await assert.rejects(
  ()=>muse.approve(SCOPE,run.threadId,{approvalId:run.approvalId,confirmation:'yes'}),
  /INVALID_CONFIRMATION/
 );
 await assert.rejects(
  ()=>muse.approve(SCOPE,run.threadId,{approvalId:run.approvalId,confirmation:'APPROVE wrong-id'}),
  /INVALID_CONFIRMATION/
 );
 // The thread is still waiting: nothing was decided.
 assert.equal(muse.thread(SCOPE,run.threadId).status,'waiting');
});

test('an approval the agent was given does not prove the effect happened',async t=>{
  const muse=open(t,APPROVAL_PLAN);
  const run=await muse.goal(SCOPE,'Delete the record');
  const done=await muse.approve(SCOPE,run.threadId,{approvalId:run.approvalId,confirmation:'APPROVE '+run.approvalId});
  // The loop reached the reply, and the reply says "Deleted." — but nothing
  // deleted anything, so the goal is not proved and must never be reported
  // as a success.
  assert.equal(done.state,'done');
  assert.equal(done.text,'Deleted.');
  assert.notEqual(done.verdict,'verified');
  assert.equal(done.verdict,'blocked');
  assert.equal(done.thread.evidence.length,0);
  assert.equal(done.thread.outstanding.length,1);
  assert.equal(done.thread.outstanding[0].capability,'record.delete');
  assert.ok(done.thread.contradictions.some(entry=>entry.type==='UNSUPPORTED_CLAIM'));
  assert.match(done.thread.summary,/record\.delete/);
});

test('an ordinary question is answered without inventing evidence',async t=>{
  const muse=open(t,JSON.stringify({
    objective:'What is the capital of France?',
    steps:[{id:'s1',kind:'respond',title:'Answer',text:'Paris.'}]
  }));
  const run=await muse.goal(SCOPE,'What is the capital of France?');
  assert.equal(run.verdict,'answered');
  assert.equal(run.thread.evidence.length,0);
  assert.equal(run.thread.outstanding.length,0);
  assert.equal(run.thread.contradictions.length,0);
});

test('the preview agent refuses a thread that is not waiting',async t=>{
 const muse=open(t,SUM_PLAN);
 const run=await muse.goal(SCOPE,'Add 12 and 25');
 await assert.rejects(
  ()=>muse.approve(SCOPE,run.threadId,{approvalId:'abc',confirmation:'APPROVE abc'}),
  /THREAD_NOT_WAITING/
 );
});

test('the preview agent refuses a confirmation that belongs to another approval',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 await assert.rejects(
  ()=>muse.approve(SCOPE,run.threadId,{approvalId:'deadbeef',confirmation:'APPROVE deadbeef'}),
  /APPROVAL_MISMATCH/
 );
});

test('the preview agent keeps threads scoped to the account',async t=>{
 const muse=open(t,SUM_PLAN);
 await muse.goal(SCOPE,'Add 12 and 25');
 assert.equal(muse.list(SCOPE).length,1);
 assert.equal(muse.list(OTHER).length,0);
 assert.equal(muse.thread(OTHER,muse.list(SCOPE)[0].threadId),null);
});

test('the preview agent records what it did in its own memory',async t=>{
 const muse=open(t,SUM_PLAN);
 const run=await muse.goal(SCOPE,'Add 12 and 25');
 assert.equal(run.memoryRecorded,true);
});

test('the preview agent is off when it has no thread store',async t=>{
 const muse=open(t,SUM_PLAN,{threads:false});
 assert.equal(muse.enabled,false);
 await assert.rejects(()=>muse.goal(SCOPE,'Add 12 and 25'),/MUSE_DISABLED/);
});

test('the preview agent refuses an empty objective',async t=>{
 const muse=open(t,SUM_PLAN);
 await assert.rejects(()=>muse.goal(SCOPE,'  '),/INVALID_MUSE_OBJECTIVE/);
});

// --- the verdict of a thread that has not finished yet ----------------------

test('a thread that is waiting keeps its verdict when it is read back',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 // The run is waiting for a decision, and it says so with a verdict rather
 // than with an empty screen.
 assert.equal(run.verdict,'waiting');
 assert.equal(run.thread.verdict,'waiting');
 assert.ok(run.thread.summary);
 assert.equal(run.thread.approval.pending,true);
 assert.equal(run.thread.approval.approvalId,run.approvalId);
 // The list and the detail agree about the same thread.
 const listed=muse.list(SCOPE).find(entry=>entry.threadId===run.threadId);
 assert.equal(listed.verdict,'waiting');
 assert.equal(muse.thread(SCOPE,run.threadId).verdict,'waiting');
});

test('a refused approval keeps its verdict and stops offering the decision',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 const refused=await muse.refuse(SCOPE,run.threadId,{approvalId:run.approvalId,confirmation:'DENY '+run.approvalId});
 assert.equal(refused.state,'failed');
 assert.equal(refused.verdict,'failed');
 assert.equal(refused.thread.verdict,'failed');
 assert.ok(refused.thread.summary);
 // The approval was consumed, so it is inactive and the controls are not
 // offered again for it.
 assert.equal(refused.thread.approval.pending,false);
 const listed=muse.list(SCOPE).find(entry=>entry.threadId===run.threadId);
 assert.equal(listed.verdict,'failed');
});

test('an approval that was granted is inactive when the thread is read back',async t=>{
 const muse=open(t,APPROVAL_PLAN);
 const run=await muse.goal(SCOPE,'Delete the record');
 const done=await muse.approve(SCOPE,run.threadId,{approvalId:run.approvalId,confirmation:'APPROVE '+run.approvalId});
 assert.equal(done.thread.approval.pending,false);
 assert.equal(done.thread.approval.approvalId,run.approvalId);
});

test('the verdict of a waiting thread survives a restart of the store',async t=>{
 const dir=scratch(t);
 const threadsPath=join(dir,'threads.sqlite');
 const memoryPath=join(dir,'memory.sqlite');
 const first=openPreviewMuse({threadsPath,memoryPath,plannerAdapter:{generate:async()=>APPROVAL_PLAN}});
 const run=await first.goal(SCOPE,'Delete the record');
 assert.equal(run.thread.verdict,'waiting');
 first.close();
 const second=openPreviewMuse({threadsPath,memoryPath,plannerAdapter:{generate:async()=>APPROVAL_PLAN}});
 t.after(()=>second.close());
 const reopened=second.thread(SCOPE,run.threadId);
 assert.equal(reopened.verdict,'waiting');
 assert.equal(reopened.approval.pending,true);
 assert.equal(second.list(SCOPE)[0].verdict,'waiting');
});
