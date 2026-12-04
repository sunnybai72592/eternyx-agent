import test from 'node:test';
import assert from 'node:assert/strict';
import {createMissionSession} from '../src/mission-session.mjs';
const context={actor:'operator',tenant:'local',resource:'local-compute'};
const tasks=[{id:'sum',tool:'math.sum',input:{values:[12,25,8]}},{id:'notes',tool:'text.stats',input:{text:'two words'}}];
const response=()=>JSON.stringify({status:'planned',tasks});
const create=(opts={})=>createMissionSession({context,adapter:{generate:async()=>response()},...opts});
test('plan review approval real execution and receipts',async()=>{
 const s=create();const p=await s.prepare('Calculate sales and text statistics');
 assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);
 assert.equal(s.approve(p.reviewHash).state,'approved');
 const done=s.execute();assert.equal(done.state,'completed');assert.equal(done.result.receipts[0].output.sum,45);assert.equal(done.result.receipts[1].output.words,2);
 assert.equal(done.result.authorization.missionHash,p.reviewHash);
});
test('no execution or approval without valid state',()=>{
 const s=create();assert.throws(()=>s.execute(),/INVALID_MISSION_STATE/);assert.throws(()=>s.approve('bad'),/INVALID_MISSION_STATE/);
});
test('wrong review digest denied without state change',async()=>{
 const s=create();await s.prepare('sum');assert.throws(()=>s.approve('incorrect'),/REVIEW_MISMATCH/);assert.equal(s.snapshot().state,'awaiting_review');
});
test('review snapshots cannot mutate internal mission',async()=>{
 const s=create();const p=await s.prepare('sum');p.mission.tasks[0].input.values.push(900);s.approve(p.reviewHash);
 const result=s.execute();assert.equal(result.result.receipts[0].output.sum,45);
 result.result.receipts[0].output.sum=0;assert.equal(s.snapshot().result.receipts[0].output.sum,45);
});
test('approved mission is not replayable',async()=>{
 const s=create();const p=await s.prepare('sum');s.approve(p.reviewHash);s.execute();
 assert.throws(()=>s.execute(),/INVALID_MISSION_STATE/);assert.throws(()=>s.approve(p.reviewHash),/INVALID_MISSION_STATE/);
});
test('cancellation before planning',async()=>{
 const s=create();s.cancel();await assert.rejects(s.prepare('sum'),/INVALID_MISSION_STATE/);
});
test('late model response cannot revive cancelled mission',async()=>{
 let release;const s=create({adapter:{generate:()=>new Promise(r=>{release=r;})}});
 const p=s.prepare('sum');assert.equal(s.snapshot().state,'planning');s.cancel();release(response());
 assert.equal((await p).state,'cancelled');assert.equal(s.snapshot().mission,null);
});
test('cancel pending review',async()=>{
 const s=create();const p=await s.prepare('sum');s.cancel();assert.throws(()=>s.approve(p.reviewHash),/INVALID_MISSION_STATE/);
});
test('cancel approved grant prevents execution',async()=>{
 const s=create();const p=await s.prepare('sum');s.approve(p.reviewHash);assert.equal(s.cancel().state,'cancelled');assert.throws(()=>s.execute(),/INVALID_MISSION_STATE/);
});
test('expired approval fails closed',async()=>{
 let time=100;const s=create({clock:()=>time});const p=await s.prepare('sum');s.approve(p.reviewHash,10);time=110;
 const result=s.execute();assert.equal(result.state,'failed');assert.equal(result.failure,'GRANT_EXPIRED');assert.equal(result.result,null);
});
test('cancel expired approval',async()=>{
 let time=100;const s=create({clock:()=>time});const p=await s.prepare('sum');s.approve(p.reviewHash,10);time=110;assert.equal(s.cancel().state,'cancelled');
});
test('unsupported objective is terminal and unexecuted',async()=>{
 const s=create({adapter:{generate:async()=>JSON.stringify({status:'unsupported',reason:'No connector'})}});assert.equal((await s.prepare('manage store')).state,'unsupported');assert.throws(()=>s.execute(),/INVALID_MISSION_STATE/);
});
test('malicious plan fails without execution',async()=>{
 const s=create({adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'x',tool:'payments.send',input:{}}]})}});
 const p=await s.prepare('transfer funds');assert.equal(p.state,'failed');assert.equal(p.result,null);
});
test('provider errors are bounded and do not expose secret error text',async()=>{
 const s=create({adapter:{generate:async()=>{throw Error('secret');}}});const p=await s.prepare('sum');assert.equal(p.failure,'PLANNING_FAILED');assert.equal(JSON.stringify(p).includes('secret'),false);
});
test('second plan while planning is rejected',async()=>{
 let release;const s=create({adapter:{generate:()=>new Promise(r=>{release=r;})}});const p=s.prepare('sum');await assert.rejects(s.prepare('other'),/INVALID_MISSION_STATE/);release(response());await p;
});
test('invalid identity context denied',()=>{assert.throws(()=>create({context:{...context,resource:'production'}}),/INVALID_SCOPE/);assert.throws(()=>create({context:{...context,admin:true}}),/INVALID_SCOPE/);});
