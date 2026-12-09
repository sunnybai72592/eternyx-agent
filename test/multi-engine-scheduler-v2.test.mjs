import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openDurableScheduler} from '../src/durable-scheduler.mjs';
import {openObjectiveQueue} from '../src/objective-queue.mjs';
import {openDurableDataflow,openDurableConditionalMissions,openUnifiedMissionQueue} from '../src/durable-dataflow.mjs';
import {openDurableKnowledgeMissions} from '../src/durable-knowledge-missions.mjs';
import {openMemoryStore} from '../src/memory.mjs';
import {objectiveAdapter,approvedRunAdapter,missionAdapter,runScheduler} from '../src/mission-scheduler.mjs';

const owner={actor:'operator',tenant:'local'};
const reviewHash='a'.repeat(64);
const candidate=id=>({id,reviewHash,priority:0});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-multi-engine-')),path=join(dir,'scheduler.sqlite');
 let now=1000;const clock=()=>now,stores=[];
 const track=s=>{stores.push(s);return s};
 const open=()=>track(openDurableScheduler(path,{mode:'local-rehearsal',clock,random:()=>0.5}));
 t.after(()=>{for(const s of stores.reverse())s.close();rmSync(dir,{recursive:true,force:true})});
 return {dir,path,clock,open,track,advance:n=>now+=n};
}
test('expired current fence cannot renew settle release or be reclaimed before recovery',t=>{
 const f=fixture(t),s=f.open(),c=s.claim('native','one');f.advance(60000);
 assert.throws(()=>s.renew(c),/SCHEDULER_LEASE_EXPIRED/);
 assert.throws(()=>s.settle(c,'completed'),/SCHEDULER_LEASE_EXPIRED/);
 assert.throws(()=>s.release(c),/SCHEDULER_LEASE_EXPIRED/);
 assert.throws(()=>s.claim('native','one'),/SCHEDULER_LEASE_EXPIRED/);
 assert.equal(s.reconciliationStatus().reviewRequired[0].state,'leased');
 assert.deepEqual(s.recoverExpired(),{recovered:1,quarantined:1});
 assert.equal(s.reconciliationStatus().reviewRequired[0].last_error,'AMBIGUOUS_LEASE_EXPIRY');
 assert.equal(s.status().due,0);
});
test('quarantine persists after reopen without a second claim or false completion',t=>{
 const f=fixture(t),s=f.open(),c=s.claim('native','one');f.advance(60000);s.recoverExpired();s.close();
 const b=f.open();assert.throws(()=>b.claim('native','one'),/DEAD_LETTERED/);
 assert.throws(()=>b.settle(c,'completed'),/CLAIM_LOST/);
 assert.deepEqual(b.recoverExpired(),{recovered:0,quarantined:0});assert.equal(b.verify().valid,true);
});
test('legacy pending lease-expired work is blocked and quarantined',t=>{
 const f=fixture(t),s=f.open();s.claim('native','one');s.close();
 const db=new DatabaseSync(f.path);db.exec("UPDATE work_items SET state='pending',claim_id=NULL,lease_until=NULL,last_error='LEASE_EXPIRED',next_attempt_at=1000");db.close();
 const b=f.open();assert.equal(b.status().due,0);assert.throws(()=>b.claim('native','one'),/RECONCILIATION_REQUIRED/);
 assert.equal(b.recoverExpired().quarantined,1);assert.equal(b.status().counts.dead,1);
});
test('actual heartbeat renews the durable outer lease while an adapter is pending',{timeout:5000},async t=>{
 const f=fixture(t),s=f.open(),started=deferred(),renewed=deferred(),finish=deferred();
 // Shorten only the test timer cadence; actual ledger expiry stays 60s.
 const wrapper={...s,heartbeatMs:5,renew(c){const until=s.renew(c);renewed.resolve(until);return until}};
 const a={kind:'native',ready:()=>[candidate('one')],claim:id=>({id}),async execute(){started.resolve();await finish.promise;return {outcome:'completed'}}};
 const running=runScheduler(wrapper,[a],{maxRounds:1});await started.promise;f.advance(20000);
 // A ref'ed timer provides a bounded failure rather than relying on an
 // unref'ed heartbeat to keep the Node test process alive.
 let timer;
 try{assert.equal(await Promise.race([renewed.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('heartbeat not observed')),1000)})]),81000);f.advance(45000);}
 finally{clearTimeout(timer);finish.resolve();}
 assert.equal((await running)[0].decision.state,'settled');
 assert.ok(s.events().some(e=>e.kind==='renewed'));
});
test('late adapter success after expiry cannot become a scheduler success',async t=>{
 const f=fixture(t),s=f.open();
 const a={kind:'native',ready:()=>[candidate('one')],claim:id=>({id}),async execute(){f.advance(60000);return {outcome:'completed'}}};
 const [r]=await runScheduler(s,[a],{maxRounds:1});assert.equal(r.decision.state,'lost');assert.equal(r.decision.reason,'SCHEDULER_LEASE_EXPIRED');
 assert.equal(s.status().counts.settled,0);assert.equal(s.recoverExpired().quarantined,1);
});
test('dispatch exceptions and unproven transient outcomes never automatically retry',async t=>{
 const f=fixture(t),s=f.open();
 const a={kind:'native',ready:()=>['one','two'].map(candidate),claim:id=>({id}),async execute(c){if(c.id==='one')throw Error('WORKER_CRASHED');return {outcome:'failed',error:'IO_TRANSIENT'}}};
 const results=await runScheduler(s,[a]);assert.equal(results.length,2);
 for(const r of results){assert.equal(r.decision.state,'dead');assert.equal(r.decision.reason,'AMBIGUOUS_INTERRUPTION');}
 assert.equal(s.status().counts.pending,0);
});
test('explicit trusted retry evidence honors backoff and cannot retry policy refusal',async t=>{
 const f=fixture(t),s=f.open();let runs=0;
 const a={kind:'native',ready:()=>[candidate('one')],claim:id=>({id}),async execute(){runs++;return {outcome:'failed',error:runs===1?'IO_TRANSIENT':'POLICY_DENIED',retrySafe:true}}};
 const [r]=await runScheduler(s,[a]);assert.equal(r.decision.retry,true);assert.equal(runs,1);
 assert.deepEqual(await runScheduler(s,[a]),[]);f.advance(r.decision.delayMs);
 const [second]=await runScheduler(s,[a]);assert.equal(second.decision.reason,'TERMINAL_FAILURE');assert.equal(runs,2);
});
test('bounded concurrent waves rotate engines and preserve every result despite observer errors',async t=>{
 const f=fixture(t),s=f.open();let active=0,peak=0;
 const adapters=['a','b','c'].map(kind=>({kind,ready:()=>[candidate('one'),candidate('two')],claim:id=>({id}),async execute(){active++;peak=Math.max(peak,active);await Promise.resolve();active--;return {outcome:'completed'}}}));
 const results=await runScheduler(s,adapters,{maxConcurrent:2,onEvent(){throw Error('observer')}});
 assert.equal(results.length,6);assert.equal(peak,2);assert.equal(s.status().counts.settled,6);
 assert.equal(new Set(results.map(r=>r.key)).size,6);
});
test('one actual scheduler coordinates objective, native, conditional and unified queues plus knowledge',async t=>{
 const f=fixture(t),s=f.open(),opts={mode:'local-rehearsal',scope:owner,clock:f.clock};
 const q=f.track(openObjectiveQueue(join(f.dir,'objective.sqlite'),{mode:'local-rehearsal',clock:f.clock})).scope(owner);
 const obj=q.submit({eventId:'objective',priority:1,graph:{objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]},dependsOn:[]}]}});
 q.approve({id:obj.id,reviewHash:obj.reviewHash,confirmation:'APPROVE '+obj.reviewHash});
 const plan=conditional=>({objective:'sum',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:[2,3]},...(conditional?{when:null}:{})}]});
 const native=f.track(openDurableDataflow(join(f.dir,'native.sqlite'),opts)),conditional=f.track(openDurableConditionalMissions(join(f.dir,'conditional.sqlite'),opts)),unified=f.track(openUnifiedMissionQueue(join(f.dir,'unified.sqlite'),opts));
 for(const [store,input] of [[native,{eventId:'same',plan:plan(false)}],[conditional,{eventId:'same',plan:plan(true)}],[unified,{eventId:'same',kind:'native',plan:plan(false)}]]){
  const p=store.prepare(input);store.approve({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 }
 const memory=f.track(openMemoryStore(join(f.dir,'memory.sqlite'))),n=memory.scope(owner).save({kind:'knowledge',title:'Inventory',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const knowledge=f.track(openDurableKnowledgeMissions(join(f.dir,'knowledge.sqlite'),{mode:'offline-review',memoryStore:memory,scope:owner,clock:f.clock}));
 const k=knowledge.prepare({eventId:'same',objective:'Reviewed inventory analysis',objectives:[{id:'a',goal:'numeric_summary',refs:[{id:n.id,revision:n.revision}],query:null,dependsOn:[]}],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'});
 knowledge.approve({eventId:k.eventId,reviewHash:k.reviewHash,confirmation:'APPROVE '+k.reviewHash});
 const adapters=[objectiveAdapter('objectives',q),approvedRunAdapter('native',native),approvedRunAdapter('conditional',conditional),approvedRunAdapter('unified',unified),approvedRunAdapter('knowledge',knowledge)];
 const events=[];
 const results=await runScheduler(s,adapters,{maxConcurrent:2,onEvent:e=>events.push(e)});
 assert.deepEqual(results.map(r=>r.claim.store).sort(),['conditional','knowledge','native','objectives','unified'],JSON.stringify({events,decisions:results.map(r=>({store:r.claim.store,decision:r.decision}))}));
 for(const r of results)assert.equal(r.decision.state,'settled',JSON.stringify(r));
 assert.equal(q.inspect(obj.id).state,'completed');
 for(const store of [native,conditional,unified,knowledge])assert.equal(store.inspect('same').state,'completed');
 assert.equal(s.verify().valid,true);assert.deepEqual(await runScheduler(s,adapters),[]);
});
test('unreviewed queues, invalid adapter contracts and ambiguous claim failures fail closed',async t=>{
 const f=fixture(t),s=f.open();
 assert.throws(()=>missionAdapter('unsafe',{execute(){throw Error('unreachable')}}),/INVALID_SCHEDULER_ADAPTER/);
 const adapter={kind:'native',ready:()=>[candidate('one')],claim(){throw Error('IO_TRANSIENT')},async execute(){throw Error('unreachable')}};
 await assert.rejects(runScheduler(s,[adapter,adapter]),/INVALID_SCHEDULER_ADAPTER/);
 await assert.rejects(runScheduler(s,[adapter],{maxConcurrent:0}),/INVALID_SCHEDULER_CONCURRENCY/);
 const [r]=await runScheduler(s,[adapter]);assert.equal(r.decision.reason,'AMBIGUOUS_INTERRUPTION');assert.equal(s.status().counts.pending,0);
});
