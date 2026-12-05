import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openUnifiedMissionQueue,openDurableDataflow} from '../src/durable-dataflow.mjs';
import {verifyUnifiedMissionRecord} from '../src/unified-mission-verification.mjs';
const scope={actor:'local-operator',tenant:'local-unified'};
const opts={mode:'local-rehearsal',scope};
const policy=(over={})=>({order:'fifo',maxTasks:8,maxPlanBytes:65536,maxWorkUnits:512,maxForecastMs:300000,reserveMs:250,...over});
const native=(eventId='native',n=2)=>({eventId,kind:'native',plan:{objective:'Reviewed sum',tasks:Array.from({length:n},(_,i)=>({id:'t'+i,kind:'literal',tool:'math.sum',input:{values:[i,1]}}))}});
const conditional=(eventId='conditional')=>({eventId,kind:'conditional',plan:{objective:'Reviewed choice',tasks:[
 {id:'source',kind:'literal',tool:'math.sum',input:{values:[1]},when:null},
 {id:'branch',kind:'literal',tool:'math.sum',input:{values:[8]},when:{ref:{taskId:'source',field:'sum'},op:'eq',value:1}}
]}});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const dispatch=p=>({policy:p.policy,scheduleHash:p.scheduleHash,confirmation:'DISPATCH '+p.scheduleHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-scheduling-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(over={})=>{const h=openUnifiedMissionQueue(path,{...opts,clock:()=>now,...over});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,advance:n=>now+=n};
}
test('policy shape and all numeric limits are strict, existing standalone API unchanged',t=>{
 const f=fixture(t),a=f.open();
 for(const p of [policy({order:'arbitrary'}),policy({maxTasks:9}),policy({maxPlanBytes:0}),policy({maxWorkUnits:513}),policy({maxForecastMs:0}),policy({reserveMs:-1}),{...policy(),extra:true}])assert.throws(()=>a.previewSchedule(p),/SCHEDULE_POLICY/);
 const legacy=openDurableDataflow(join(f.dir,'old.sqlite'),opts);try{assert.equal(legacy.previewSchedule,undefined);}finally{legacy.close();}
 assert.equal(a.status().retained,0);
});
test('preview accounts for all declared tasks and omits raw inputs and results',t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(conditional());a.approve(approval(p));
 const v=a.previewSchedule(policy()),c=v.candidates[0];
 assert.equal(c.taskCount,2);assert.equal(c.workUnits,5);assert.equal(c.forecastMs,10250);
 assert.equal(c.kind,'conditional');assert.equal(c.reviewHash,p.reviewHash);assert.equal(v.selectedEventId,p.eventId);
 assert.equal(Object.hasOwn(c,'plan'),false);assert.equal(Object.hasOwn(c,'result'),false);assert.equal(JSON.stringify(v).includes('Reviewed choice'),false);
});
test('budget rejects each oversized measure without consuming approval',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native('large',4));a.approve(approval(p));
 for(const [over,reason] of [[{maxTasks:3},'task-limit'],[{maxPlanBytes:1},'plan-byte-limit'],[{maxWorkUnits:1},'work-unit-limit'],[{maxForecastMs:1},'forecast-limit']]){
  const v=a.previewSchedule(policy(over));assert.equal(v.selectedEventId,null);assert.ok(v.candidates[0].reasons.includes(reason));
  assert.equal(await a.dispatchScheduled(dispatch(v)),null);assert.equal(a.inspect(p.eventId).state,'approved');
 }
});
test('three order modes choose deterministic eligible missions across engines',async t=>{
 const f=fixture(t),a=f.open(),old=a.prepare(native('old',4));f.advance(10);
 const small=a.prepare(native('small',1)),branch=a.prepare(conditional());a.approve(approval(branch));f.advance(1);a.approve(approval(small));a.approve(approval(old));
 assert.equal(a.previewSchedule(policy()).selectedEventId,'conditional');
 assert.equal(a.previewSchedule(policy({order:'earliest-deadline'})).selectedEventId,'old');
 assert.equal(a.previewSchedule(policy({order:'smallest-workload'})).selectedEventId,'small');
 const v=a.previewSchedule(policy({maxTasks:2,order:'earliest-deadline'}));
 assert.equal(v.selectedEventId,'conditional');assert.ok(v.candidates.find(c=>c.eventId==='old').reasons.includes('task-limit'));
 const done=await a.dispatchScheduled(dispatch(v));assert.equal(done.eventId,'conditional');assert.equal(done.state,'completed');
 assert.equal(verifyUnifiedMissionRecord(done,scope,branch.reviewHash),true);assert.equal(a.inspect('old').state,'approved');
});
test('reviewed scheduling digest and exact dispatch confirmation are required',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native());a.approve(approval(p));const v=a.previewSchedule(policy());
 await assert.rejects(a.dispatchScheduled({...dispatch(v),confirmation:'DISPATCH no'}),/SCHEDULE_APPROVAL/);
 await assert.rejects(a.dispatchScheduled({...dispatch(v),policy:policy({reserveMs:0})}),/SCHEDULE_STALE/);
 assert.equal(a.inspect(p.eventId).state,'approved');assert.equal((await a.dispatchScheduled(dispatch(v))).state,'completed');
 await assert.rejects(a.dispatchScheduled(dispatch(v)),/SCHEDULE_STALE/);
});
test('changed approval snapshot after preview is denied under the claim transaction',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(native()),q=b.prepare(conditional());
 a.approve(approval(p));const v=a.previewSchedule(policy());b.approve(approval(q));
 await assert.rejects(a.dispatchScheduled(dispatch(v)),/SCHEDULE_STALE/);
 assert.equal(a.inspect(p.eventId).state,'approved');const next=b.previewSchedule(policy());
 const done=await b.dispatchScheduled(dispatch(next));assert.equal(done.eventId,p.eventId);
});
test('remaining deadline and reserve are checked again at dispatch; no stale approval consumed',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native());a.approve(approval(p));
 const v=a.previewSchedule(policy());f.advance(290000);
 await assert.rejects(a.dispatchScheduled(dispatch(v)),/SCHEDULE_STALE/);
 const next=a.previewSchedule(policy());assert.equal(next.selectedEventId,null);assert.deepEqual(next.candidates[0].reasons,['insufficient-review-window']);
 assert.equal(a.inspect(p.eventId).state,'approved');f.advance(10000);assert.equal(a.previewSchedule(policy()).candidates.length,0);assert.equal(a.inspect(p.eventId).state,'expired');
});
test('running claim blocks both scheduling preview and dispatch without duplicate execution',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(native()),q=b.prepare(conditional());a.approve(approval(p));b.approve(approval(q));
 const preview=b.previewSchedule(policy()),pending=a.dispatchScheduled(dispatch(preview));
 try{const busy=b.previewSchedule(policy());assert.equal(busy.blockedByRunning,p.eventId);assert.equal(busy.selectedEventId,null);await assert.rejects(b.dispatchScheduled(dispatch(preview)),/BUSY/);}
 finally{assert.equal((await pending).state,'completed');}
 assert.equal((await b.dispatchScheduled(dispatch(b.previewSchedule(policy())))).eventId,q.eventId);
});
test('schedule hash survives restart for unchanged eligible set; ordinary FIFO still works',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native()),q=a.prepare(conditional());a.approve(approval(p));a.approve(approval(q));const v=a.previewSchedule(policy());a.close();f.advance(1);
 const b=f.open();assert.equal(b.previewSchedule(policy()).scheduleHash,v.scheduleHash);
 assert.equal((await b.dispatchScheduled(dispatch(v))).eventId,p.eventId);
 assert.equal((await b.dispatchNext('DISPATCH_NEXT_APPROVED')).eventId,q.eventId);
});
test('CLI exposes non-executing schedule preview and rejects noninteractive reviewed dispatch',t=>{
 const f=fixture(t),file=join(f.dir,'policy.json'),cli=fileURLToPath(new URL('../src/unified-mission-cli.mjs',import.meta.url));writeFileSync(file,JSON.stringify(policy()));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},input:'DISPATCH no\n',encoding:'utf8',timeout:15000});
 const denied=run('dispatch',file);assert.equal(denied.status,1,denied.stderr);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.path),false);
 const a=f.open({clock:Date.now}),p=a.prepare(native());a.approve(approval(p));a.close();
 const result=run('schedule',file);assert.equal(result.status,0,result.stderr);const v=JSON.parse(result.stdout);assert.equal(v.selectedEventId,p.eventId);
 assert.equal(f.open({clock:Date.now}).inspect(p.eventId).state,'approved');
});
