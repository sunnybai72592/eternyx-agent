import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkforce} from '../src/workforce.mjs';
const context={actor:'owner',tenant:'local',resource:'local-compute'};
const plan=n=>JSON.stringify({status:'planned',tasks:[{id:'a',tool:'math.sum',input:{values:[n,1]}}]});
function fixture(options={}) {
 const calls=[];const pending=new Map();
 const adapter={generate:({objective})=>{calls.push(objective);return new Promise((resolve,reject)=>pending.set(objective,{resolve,reject}));}};
 const w=createWorkforce({adapter,context,...options});
 return {w,calls,finish:(o,n=1)=>pending.get(o).resolve(plan(n)),fail:o=>pending.get(o).reject(Error('secret'))};
}
test('overlapping planning calls obey concurrency and queue bounds',async()=>{
 const {w,calls,finish}=fixture();
 const a=w.submit('a'),b=w.submit('b'),c=w.submit('c');
 assert.deepEqual(calls,['a','b']);assert.equal(w.status().activePlanning,2);assert.equal(c.state,'queued');
 finish('b',2);await w.waitForPlan(b.id);assert.deepEqual(calls,['a','b','c']);assert.equal(w.status().activePlanning,2);
 finish('c');finish('a');await Promise.all([w.waitForPlan(a.id),w.waitForPlan(c.id)]);assert.equal(w.status().activePlanning,0);
});
test('priority queue uses FIFO within equal priority, no preemption',async()=>{
 const {w,calls,finish}=fixture({maxParallel:1});
 const a=w.submit('a'),b=w.submit('b'),c=w.submit('c',{priority:2}),d=w.submit('d',{priority:2});
 finish('a');await w.waitForPlan(a.id);assert.deepEqual(calls,['a','c']);
 finish('c');await w.waitForPlan(c.id);assert.deepEqual(calls,['a','c','d']);
 finish('d');await w.waitForPlan(d.id);finish('b');await w.waitForPlan(b.id);
 assert.deepEqual(calls,['a','c','d','b']);
});
test('queued cancellation never contacts provider',async()=>{
 const {w,calls,finish}=fixture({maxParallel:1});
 const a=w.submit('a'),b=w.submit('b');w.cancel(b.id);
 assert.equal((await w.waitForPlan(b.id)).state,'cancelled');
 finish('a');await w.waitForPlan(a.id);assert.deepEqual(calls,['a']);assert.equal(w.status().queued,0);
});
test('running cancellation retains slot and rejects late result',async()=>{
 const {w,calls,finish}=fixture({maxParallel:1});
 const a=w.submit('a'),b=w.submit('b');w.cancel(a.id);
 assert.equal(w.inspect(a.id).state,'cancelled');assert.equal(w.status().activePlanning,1);assert.deepEqual(calls,['a']);
 assert.throws(()=>w.forget(a.id),/MISSION_NOT_TERMINAL/);
 finish('a');assert.equal((await w.waitForPlan(a.id)).state,'cancelled');assert.equal(w.inspect(a.id).session.mission,null);
 assert.deepEqual(calls,['a','b']);finish('b');await w.waitForPlan(b.id);
});
test('provider failure isolated; other mission completes real computation',async()=>{
 const {w,fail,finish}=fixture();const a=w.submit('a'),b=w.submit('b');
 fail('a');finish('b',44);
 assert.equal((await w.waitForPlan(a.id)).state,'failed');
 const p=await w.waitForPlan(b.id);assert.equal(p.state,'awaiting_review');assert.equal(p.session.result,null);
 w.approve(b.id,p.session.reviewHash);assert.equal(w.execute(b.id).session.result.receipts[0].output.sum,45);
 assert.equal(w.inspect(a.id).session.failure,'PLANNING_FAILED');
});
test('each mission requires its own exact approval and cannot replay',async()=>{
 const {w,finish}=fixture();const a=w.submit('a'),b=w.submit('b');finish('a',4);finish('b',9);
 const [pa,pb]=await Promise.all([w.waitForPlan(a.id),w.waitForPlan(b.id)]);
 assert.throws(()=>w.execute(a.id),/INVALID_MISSION_STATE/);
 assert.throws(()=>w.approve(b.id,pa.session.reviewHash),/REVIEW_MISMATCH/);
 w.approve(a.id,pa.session.reviewHash);w.approve(b.id,pb.session.reviewHash);
 assert.equal(w.execute(a.id).session.result.receipts[0].output.sum,5);
 assert.equal(w.execute(b.id).session.result.receipts[0].output.sum,10);
 assert.throws(()=>w.execute(a.id),/INVALID_MISSION_STATE/);
});
test('approved cancellation does not cancel other mission',async()=>{
 const {w,finish}=fixture();const a=w.submit('a'),b=w.submit('b');finish('a');finish('b');
 const [pa,pb]=await Promise.all([w.waitForPlan(a.id),w.waitForPlan(b.id)]);
 w.approve(a.id,pa.session.reviewHash);w.approve(b.id,pb.session.reviewHash);w.cancel(a.id);
 assert.throws(()=>w.execute(a.id),/INVALID_MISSION_STATE/);assert.equal(w.execute(b.id).state,'completed');
});
test('retention capacity bounded; only settled terminal missions removable',async()=>{
 const {w,finish}=fixture({maxParallel:1,maxRetained:2});const a=w.submit('a'),b=w.submit('b');
 assert.throws(()=>w.submit('c'),/WORKFORCE_CAPACITY/);assert.throws(()=>w.forget(b.id),/MISSION_NOT_TERMINAL/);
 w.cancel(b.id);w.forget(b.id);const c=w.submit('c');
 finish('a');await w.waitForPlan(a.id);finish('c');await w.waitForPlan(c.id);
 assert.throws(()=>w.forget(a.id),/MISSION_NOT_TERMINAL/);
 w.cancel(a.id);w.forget(a.id);assert.throws(()=>w.inspect(a.id),/MISSION_NOT_FOUND/);
});
test('invalid inputs rejected before provider call',()=>{
 const {w,calls}=fixture();
 for(const x of ['',null,'x'.repeat(2001)])assert.throws(()=>w.submit(x),/INVALID_OBJECTIVE/);
 for(const priority of [-1,3,1.5])assert.throws(()=>w.submit('a',{priority}),/INVALID_PRIORITY/);
 assert.deepEqual(calls,[]);
 assert.throws(()=>w.cancel('absent'),/MISSION_NOT_FOUND/);
});
test('limits and production context rejected',()=>{
 for(const maxParallel of [0,5,1.5])assert.throws(()=>fixture({maxParallel}),/INVALID_WORKFORCE_LIMIT/);
 assert.throws(()=>fixture({maxParallel:2,maxRetained:1}),/INVALID_WORKFORCE_LIMIT/);
 assert.throws(()=>fixture({context:{...context,resource:'production'}}),/INVALID_SCOPE/);
});
test('status snapshots are detached from actual mission',async()=>{
 const {w,finish}=fixture();const a=w.submit('a');finish('a',5);await w.waitForPlan(a.id);
 const p=w.status().missions[0];p.session.mission.tasks[0].input.values.push(999);
 w.approve(a.id,p.session.reviewHash);assert.equal(w.execute(a.id).session.result.receipts[0].output.sum,6);
});
test('expiry of one approval leaves another valid',async()=>{
 let time=100;const {w,finish}=fixture({clock:()=>time});const a=w.submit('a'),b=w.submit('b');finish('a');finish('b');
 const [pa,pb]=await Promise.all([w.waitForPlan(a.id),w.waitForPlan(b.id)]);
 w.approve(a.id,pa.session.reviewHash,10);w.approve(b.id,pb.session.reviewHash,100);time=110;
 assert.equal(w.execute(a.id).session.failure,'GRANT_EXPIRED');assert.equal(w.execute(b.id).state,'completed');
});
