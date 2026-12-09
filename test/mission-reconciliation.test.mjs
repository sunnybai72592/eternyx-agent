import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {openDurableDataflow,openDurableConditionalMissions,openUnifiedMissionQueue} from '../src/durable-dataflow.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openDurableKnowledgeMissions} from '../src/durable-knowledge-missions.mjs';
import {openMemoryStore} from '../src/memory.mjs';
import {runVerifiedTool} from '../src/core.mjs';
import {approvedRunAdapter,objectiveAdapter,runScheduler} from '../src/mission-scheduler.mjs';
const owner={actor:'operator',tenant:'local'};
const h='a'.repeat(64);
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-reconciliation-')),path=join(dir,'scheduler.sqlite');let now=1000;
 const clock=()=>now,handles=[],track=x=>{handles.push(x);return x};
 const open=()=>track(openDurableScheduler(path,{mode:'local-rehearsal',clock}));
 t.after(()=>{for(const x of handles.reverse())x.close();rmSync(dir,{recursive:true,force:true})});
 return {dir,path,clock,track,open,advance:n=>now+=n};
}
const req=p=>({store:p.store,workId:p.workId,reconciliationHash:p.reconciliationHash,confirmation:'RECONCILE '+p.reconciliationHash});
const mock=(state='completed',changes={})=>({kind:'fixture',ready:()=>[],claim(){throw Error('no execution')},execute(){throw Error('no execution')},recoveryEvidence:id=>({id,reviewHash:h,state,resultHash:state==='completed'?'b'.repeat(64):null,...changes})});
test('legacy unbound quarantine cannot acquire a reviewed provenance retroactively',t=>{
 const f=fixture(t),s=f.open();s.register(mock());s.claim('fixture','one');f.advance(60000);s.recoverExpired();
 assert.throws(()=>s.previewReconciliation('fixture','one'),/RECOVERY_UNBOUND/);
 assert.throws(()=>s.claim('fixture','one',h),/DEAD_LETTERED/);
});
test('ambiguous interruption is reviewable, terminal policy failure is not',t=>{
 const f=fixture(t),s=f.open();s.register(mock());const a=s.claim('fixture','one',h),b=s.claim('fixture','two',h);
 s.settle(a,'interrupted',{error:'WORKER_CRASHED'});s.settle(b,'failed',{error:'POLICY_DENIED'});
 assert.equal(s.previewReconciliation('fixture','one').action,'record-completed');
 assert.throws(()=>s.previewReconciliation('fixture','two'),/RECOVERY_NOT_AMBIGUOUS/);
});
test('running and unverified outcomes remain quarantined, not automatically resumed',t=>{
 const f=fixture(t),s=f.open();s.register(mock('running'));s.claim('fixture','one',h);f.advance(60000);s.recoverExpired();
 const p=s.previewReconciliation('fixture','one');assert.equal(p.action,'hold');
 assert.throws(()=>s.reconcile(req(p)),/RECOVERY_HELD/);assert.equal(s.status().counts.dead,1);
});
test('review hash mismatch fails closed and absence of adapter is not evidence',t=>{
 const f=fixture(t),s=f.open();s.claim('fixture','one',h);f.advance(60000);s.recoverExpired();
 assert.throws(()=>s.previewReconciliation('fixture','one'),/ADAPTER_REQUIRED/);
 s.register(mock('completed',{reviewHash:'c'.repeat(64)}));
 assert.throws(()=>s.previewReconciliation('fixture','one'),/EVIDENCE_MISMATCH/);
});
test('changed evidence invalidates previous review and no arbitrary approval works',t=>{
 const f=fixture(t),s=f.open();let resultHash='b'.repeat(64);s.register({...mock(),recoveryEvidence:id=>({id,reviewHash:h,state:'completed',resultHash})});
 s.claim('fixture','one',h);f.advance(60000);s.recoverExpired();const p=s.previewReconciliation('fixture','one');
 assert.throws(()=>s.reconcile({...req(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 resultHash='c'.repeat(64);assert.throws(()=>s.reconcile(req(p)),/REVIEW_CHANGED/);
 assert.equal(s.status().counts.dead,1);
});
test('reviewed completion survives reopen and does not run the adapter twice',t=>{
 const f=fixture(t),s=f.open();s.register(mock());const c=s.claim('fixture','one',h);f.advance(60000);s.recoverExpired();const p=s.previewReconciliation('fixture','one');s.close();
 const b=f.open();b.register(mock());assert.deepEqual(b.reconcile(req(p)),{state:'settled',action:'record-completed',executionPerformed:false});
 assert.throws(()=>b.reconcile(req(p)),/RECOVERY_INACTIVE/);assert.throws(()=>b.settle(c,'completed'),/CLAIM_LOST/);assert.throws(()=>b.claim('fixture','one',h),/ALREADY_SETTLED/);
 assert.equal(b.events().filter(e=>e.kind==='reconciled_completed').length,1);assert.equal(b.verify().valid,true);
});
test('bound reviewed claim cannot change review after unused slot release',t=>{
 const f=fixture(t),s=f.open(),c=s.claim('fixture','one',h);s.release(c);
 assert.throws(()=>s.claim('fixture','one','b'.repeat(64)),/REVIEW_MISMATCH/);
 assert.throws(()=>s.claim('fixture','one'),/REVIEW_MISMATCH/);
 assert.equal(s.claim('fixture','one',h).fence,2);
});
test('resume requires inner fence binding, verified checkpoints and permitted budget',t=>{
 const f=fixture(t),s=f.open();const a={...mock('interrupted',{error:'CLAIM_EXPIRED',innerFence:2,checkpointHash:'b'.repeat(64),checkpointCount:1}),resumeReviewed(){throw Error('no execution')}};
 s.register(a);const c=s.claim('fixture','one',h);s.bindInner(c,1);
 assert.throws(()=>s.bindInner(c,2),/INNER_ALREADY_BOUND/);f.advance(60000);s.recoverExpired();
 assert.equal(s.previewReconciliation('fixture','one').action,'hold');
});
test('real inner terminal receipts reconcile across five queue types without duplicate execution',async t=>{
 const f=fixture(t),s=f.open(),opts={mode:'local-rehearsal',scope:owner,clock:f.clock};
 const q=f.track(openObjectiveQueue(join(f.dir,'objective.sqlite'),{mode:'local-rehearsal',clock:f.clock})).scope(owner);
 const obj=q.submit({eventId:'obj',priority:1,graph:{objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]}]}});
 q.approve({id:obj.id,reviewHash:obj.reviewHash,confirmation:'APPROVE '+obj.reviewHash});
 const oa=objectiveAdapter('objectives',q);s.register(oa);
 const outer=s.claim('objectives',obj.id,obj.reviewHash),inner=q.claimNext(obj.id);s.bindInner(outer,inner.fence);
 const done=await q.dispatchClaim(inner);assert.equal(done.state,'completed');
 const plan=conditional=>({objective:'sum',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:[2,3]},...(conditional?{when:null}:{})}]});
 const native=f.track(openDurableDataflow(join(f.dir,'native.sqlite'),opts)),conditional=f.track(openDurableConditionalMissions(join(f.dir,'conditional.sqlite'),opts)),unified=f.track(openUnifiedMissionQueue(join(f.dir,'unified.sqlite'),opts));
 const memory=f.track(openMemoryStore(join(f.dir,'memory.sqlite'))),n=memory.scope(owner).save({kind:'knowledge',title:'Inventory',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const knowledge=f.track(openDurableKnowledgeMissions(join(f.dir,'knowledge.sqlite'),{mode:'offline-review',memoryStore:memory,scope:owner,clock:f.clock}));
 const inputs=[['native',native,{eventId:'same',plan:plan(false)}],['conditional',conditional,{eventId:'same',plan:plan(true)}],['unified',unified,{eventId:'same',kind:'native',plan:plan(false)}],['knowledge',knowledge,{eventId:'same',objective:'Reviewed inventory analysis',objectives:[{id:'a',goal:'numeric_summary',refs:[{id:n.id,revision:n.revision}],query:null,dependsOn:[]}],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'}]];
 const records=[{kind:'objectives',id:obj.id,resultHash:done.result.resultHash}];const adapters=[oa];
 for(const [kind,store,input] of inputs){
  const p=store.prepare(input);store.approve({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
  const a=approvedRunAdapter(kind,store);s.register(a);adapters.push(a);s.claim(kind,p.eventId,p.reviewHash);
  const result=await store.dispatchClaim(store.claimApproved(p.eventId));assert.equal(result.state,'completed');
  records.push({kind,id:p.eventId,resultHash:result.result.resultHash});
 }
 f.advance(60000);assert.equal(s.recoverExpired().quarantined,5);
 for(const record of records){
  const p=s.previewReconciliation(record.kind,record.id);assert.equal(p.action,'record-completed');assert.equal(p.resultHash,record.resultHash);
  assert.equal(s.reconcile(req(p)).state,'settled');
 }
 assert.deepEqual(await runScheduler(s,adapters),[]);assert.equal(s.status().counts.settled,5);assert.equal(s.verify().valid,true);
});
test('interrupted inner objective with no checkpoints stays on hold even when bound',t=>{
 const f=fixture(t),s=f.open(),q=f.track(openObjectiveQueue(join(f.dir,'objective.sqlite'),{mode:'local-rehearsal',clock:f.clock})).scope(owner);
 const p=q.submit({eventId:'obj',priority:1,graph:{objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]}]}});
 q.approve({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});s.register(objectiveAdapter('objectives',q));
 const c=s.claim('objectives',p.id,p.reviewHash),inner=q.claimNext(p.id);s.bindInner(c,inner.fence);
 q.settle({id:inner.id,token:inner.token,outcome:'interrupted',result:null,error:'CLAIM_EXPIRED'});
 f.advance(60000);s.recoverExpired();assert.equal(s.previewReconciliation('objectives',p.id).action,'hold');
});

function interruptedCheckpoint(t){
 const f=fixture(t),s=f.open(),path=join(f.dir,'objective.sqlite');
 const q=f.track(openObjectiveQueue(path,{mode:'local-rehearsal',clock:f.clock})).scope(owner);
 const p=q.submit({eventId:'resume',priority:1,graph:{objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]},{id:'b',tool:'math.sum',input:{values:[4,5]},dependsOn:['a']}]}});q.approve({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 const adapter=objectiveAdapter('objectives',q),c=s.claim('objectives',p.id,p.reviewHash),inner=q.claimNext(p.id);s.bindInner(c,inner.fence);
 q.recordCheckpoint({id:p.id,token:inner.token,taskId:'a',receipt:runVerifiedTool('math.sum',{values:[2,3]},'a'),threadId:1});
 q.settle({id:p.id,token:inner.token,outcome:'interrupted',result:null,error:'CLAIM_EXPIRED'});f.advance(60000);s.recoverExpired();
 return {f,s,q,p,adapter,path};
}
test('inner commit followed by lost outer settlement is recoverable only with original reviewed intent',async t=>{
 const {f,s,q,p,adapter,path}=interruptedCheckpoint(t);
 s.register({...adapter,resumeReviewed(b,h){adapter.resumeReviewed(b,h);throw Error('INJECTED_AFTER_INNER_COMMIT')}});
 const preview=s.previewReconciliation('objectives',p.id);assert.equal(preview.action,'reviewed-resume');
 assert.throws(()=>s.reconcile(req(preview)),/INJECTED_AFTER_INNER_COMMIT/);
 assert.equal(s.status().counts.dead,1);assert.equal(q.inspect(p.id).state,'approved');assert.equal(q.recoveryResumeReceipt(p.id),preview.reconciliationHash);
 assert.throws(()=>s.claim('objectives',p.id,p.reviewHash),/DEAD_LETTERED/);
 const expiry=q.inspect(p.id).expiresAt;s.close();f.advance(100);
 const reopened=f.open(),inner=f.track(openObjectiveQueue(path,{mode:'local-rehearsal',clock:f.clock})).scope(owner),a=objectiveAdapter('objectives',inner);reopened.register(a);
 assert.deepEqual(reopened.previewReconciliation('objectives',p.id),preview);
 const fake='f'.repeat(64);assert.throws(()=>reopened.reconcile({...req(preview),reconciliationHash:fake,confirmation:'RECONCILE '+fake}),/REVIEW_CHANGED/);
 assert.deepEqual(reopened.reconcile(req(preview)),{state:'pending',action:'reviewed-resume',executionPerformed:false});
 assert.equal(inner.inspect(p.id).expiresAt,expiry);
 assert.equal(reopened.events().filter(e=>e.kind==='recovery_resume_intent').length,1);
 assert.equal(reopened.events().filter(e=>e.kind==='reconciled_resume').length,1);assert.equal(reopened.verify().valid,true);
 assert.throws(()=>reopened.reconcile(req(preview)),/RECOVERY_INACTIVE/);
 const out=await runScheduler(reopened,[a]);assert.equal(out.length,1);assert.equal(inner.inspect(p.id).state,'completed');assert.equal(inner.checkpoints(p.id).length,2);
});
test('failure before inner commit retains intent; unrelated direct resume cannot satisfy it',t=>{
 const {f,s,q,p,adapter}=interruptedCheckpoint(t);
 s.register({...adapter,resumeReviewed(){throw Error('BEFORE_INNER_COMMIT')}});
 const preview=s.previewReconciliation('objectives',p.id);assert.throws(()=>s.reconcile(req(preview)),/BEFORE_INNER_COMMIT/);
 assert.equal(q.inspect(p.id).state,'interrupted');assert.equal(s.status().counts.dead,1);
 q.resume({id:p.id,reviewHash:p.reviewHash,confirmation:'RESUME '+p.reviewHash});
 assert.equal(q.recoveryResumeReceipt(p.id),null);const reopened=f.open();reopened.register(adapter);
 assert.throws(()=>reopened.reconcile(req(preview)),/RECOVERY_INTENT_CHANGED/);assert.equal(reopened.status().counts.dead,1);
});
test('retry of intent before inner commit works; expired receipt cannot revive approval',t=>{
 const {f,s,q,p,adapter}=interruptedCheckpoint(t);
 s.register({...adapter,resumeReviewed(){throw Error('BEFORE_INNER_COMMIT')}});
 const preview=s.previewReconciliation('objectives',p.id);assert.throws(()=>s.reconcile(req(preview)),/BEFORE_INNER_COMMIT/);
 const b=f.open();b.register({...adapter,resumeReviewed(body,h){adapter.resumeReviewed(body,h);throw Error('AFTER_INNER_COMMIT')}});
 assert.throws(()=>b.reconcile(req(preview)),/AFTER_INNER_COMMIT/);assert.equal(q.recoveryResumeReceipt(p.id),preview.reconciliationHash);
 f.advance(300000);const c=f.open();c.register(adapter);assert.throws(()=>c.reconcile(req(preview)),/RECOVERY_INTENT_CHANGED/);
 assert.equal(q.inspect(p.id).state,'expired');assert.equal(c.status().counts.dead,1);
});
