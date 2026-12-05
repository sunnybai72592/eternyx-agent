import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openUnifiedMissionQueue} from '../src/durable-dataflow.mjs';
import {buildAdaptiveSchedule,validateAdaptivePolicy} from '../src/adaptive-queue-scheduling.mjs';
const scope={actor:'local-operator',tenant:'local-unified'},opts={mode:'local-rehearsal',scope};
const base={order:'fifo',maxTasks:8,maxPlanBytes:65536,maxWorkUnits:512,maxForecastMs:60000,reserveMs:250};
const policy=(over={})=>({basePolicy:{...base},minimumSamples:2,marginPercent:25,order:'baseline',...over});
const plan=(n=1,conditional=false)=>({objective:'Synthetic private objective',tasks:Array.from({length:n},(_,i)=>({id:'t'+i,kind:'literal',tool:'math.sum',input:{values:[i+1]},...(conditional?{when:null}:{})}))});
const input=(eventId,n=1,conditional=false)=>({eventId,kind:conditional?'conditional':'native',plan:plan(n,conditional)});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const dispatch=r=>({policy:r.policy,scheduleHash:r.scheduleHash,confirmation:'DISPATCH ADAPTIVE '+r.scheduleHash});
const row=(eventId,n=1,conditional=false,expiresAt=301000)=>({eventId,state:'approved',reviewHash:'a'.repeat(64),approvedAt:1000,manifest:{expiresAt,dataflow:{schema:conditional?'eternyx-conditional-v1':'eternyx-native-dataflow-v1',plan:plan(n,conditional),limits:{timeoutMs:5000}}}});
const sample=(eventId,elapsedMs,over={})=>({eventId,kind:'native',taskCount:1,reviewHash:'b'.repeat(64),outcome:'completed',elapsedMs,resultHash:'c'.repeat(64),...over});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-adaptive-queue-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(over={})=>{const h=openUnifiedMissionQueue(path,{...opts,clock:()=>now,...over});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,advance:n=>now+=n};
}
test('strict policy bounds and explicit order choice',()=>{
 for(const p of [policy({minimumSamples:1}),policy({minimumSamples:17}),policy({marginPercent:-1}),policy({marginPercent:201}),policy({order:'auto'}),policy({basePolicy:{...base,maxTasks:9}}),{...policy(),extra:true}])assert.throws(()=>validateAdaptivePolicy(p),/UNIFIED_(ADAPTIVE|SCHEDULE)_POLICY/);
});
test('sparse, unsuccessful and mismatched history never reduce baseline allowance',()=>{
 const r=buildAdaptiveSchedule([row('a')],1000,policy(),scope,[sample('x',1),sample('y',99999,{outcome:'failed'}),sample('z',99999,{kind:'conditional'}),sample('other',99999,{taskCount:2})]);
 const c=r.candidates[0];assert.equal(c.sampleCount,1);assert.equal(c.calibration,'insufficient-history');assert.equal(c.effectiveForecastMs,5250);assert.equal(c.eligible,true);
});
test('matched completed samples use maximum plus margin and cannot relax baseline',()=>{
 const samples=[sample('a',8000),sample('b',10000)];
 const r=buildAdaptiveSchedule([row('candidate')],1000,policy(),scope,samples),c=r.candidates[0];
 assert.equal(c.observedMaxMs,10000);assert.equal(c.observationAllowanceMs,12750);assert.equal(c.effectiveForecastMs,12750);assert.deepEqual(c.sampleEventIds,['a','b']);
 const low=buildAdaptiveSchedule([row('candidate')],1000,policy(),scope,[sample('a',1),sample('b',2)]);assert.equal(low.candidates[0].effectiveForecastMs,5250);
});
test('observed admission is stricter for budget and deadline; huge values saturate safely',()=>{
 const samples=[sample('a',8000),sample('b',10000)];
 const r=buildAdaptiveSchedule([row('a',1,false,11000)],1000,policy({basePolicy:{...base,maxForecastMs:10000}}),scope,samples);
 assert.deepEqual(r.candidates[0].reasons,['observed-forecast-limit','observed-review-window']);assert.equal(r.selectedEventId,null);
 const huge=buildAdaptiveSchedule([row('b')],1000,policy(),scope,[sample('x',Number.MAX_SAFE_INTEGER),sample('y',1)]);
 assert.equal(huge.candidates[0].effectiveForecastMs,300001);assert.equal(huge.selectedEventId,null);
});
test('observed order ranks by effective allowance and retains stable baseline tie order',()=>{
 const rows=[row('a'),row('b',2),row('c',2,true),row('d',2,true)],samples=[sample('x',10000),sample('y',10000)];
 const r=buildAdaptiveSchedule(rows,1000,policy({order:'observed-duration'}),scope,samples);
 assert.deepEqual(r.candidates.map(c=>c.eventId),['b','c','d','a']);assert.equal(r.selectedEventId,'b');
 assert.equal(buildAdaptiveSchedule(rows,1000,policy(),scope,samples).selectedEventId,'a');
 assert.equal(r.scheduleHash,buildAdaptiveSchedule(rows,1000,policy({order:'observed-duration'}),scope,[...samples].reverse()).scheduleHash);
});
test('actual persisted worker observations feed review and dispatch after reopening',async t=>{
 const f=fixture(t),a=f.open();for(const id of ['history1','history2'])assert.equal((await a.execute(approval(a.prepare(input(id))))).state,'completed');
 const p=a.prepare(input('candidate'));a.approve(approval(p));const v=a.previewAdaptiveSchedule(policy());
 assert.equal(v.candidates[0].sampleCount,2);assert.equal(v.candidates[0].calibration,'observed');assert.equal(v.selectedEventId,'candidate');a.close();
 const b=f.open();assert.equal(b.previewAdaptiveSchedule(policy()).scheduleHash,v.scheduleHash);
 const done=await b.dispatchAdaptive(dispatch(v));assert.equal(done.state,'completed');assert.equal(done.eventId,p.eventId);
 const sample=b.telemetry().samples.find(s=>s.eventId===p.eventId);assert.equal(sample.scheduleHash,v.scheduleHash);assert.equal(sample.dispatchMode,'reviewed-schedule');
});
test('new completed telemetry invalidates reviewed schedule even if approved candidates stay unchanged',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input('candidate'));a.approve(approval(p));
 const v=a.previewAdaptiveSchedule(policy());assert.equal((await b.execute(approval(b.prepare(input('history'))))).state,'completed');
 await assert.rejects(a.dispatchAdaptive(dispatch(v)),/SCHEDULE_STALE/);assert.equal(a.inspect(p.eventId).state,'approved');
 const next=a.previewAdaptiveSchedule(policy());assert.notEqual(next.evidenceHash,v.evidenceHash);assert.equal((await a.dispatchAdaptive(dispatch(next))).state,'completed');
});
test('exact adaptive authority, cross-mode digest separation and replay denial',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input('candidate'));a.approve(approval(p));
 const v=a.previewAdaptiveSchedule(policy());await assert.rejects(a.dispatchAdaptive({...dispatch(v),confirmation:'DISPATCH '+v.scheduleHash}),/ADAPTIVE_APPROVAL/);
 const baseline=a.previewSchedule(base);await assert.rejects(a.dispatchAdaptive({...dispatch(v),scheduleHash:baseline.scheduleHash,confirmation:'DISPATCH ADAPTIVE '+baseline.scheduleHash}),/SCHEDULE_STALE/);
 await assert.rejects(a.dispatchAdaptive({...dispatch(v),policy:policy({marginPercent:50})}),/SCHEDULE_STALE/);
 assert.equal((await a.dispatchAdaptive(dispatch(v))).state,'completed');await assert.rejects(a.dispatchAdaptive(dispatch(v)),/SCHEDULE_STALE/);
});
test('running fence and remaining-window change deny stale adaptive dispatch',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input('candidate')),q=b.prepare(input('other'));a.approve(approval(p));b.approve(approval(q));
 const preview=a.previewAdaptiveSchedule(policy()),pending=a.dispatchAdaptive(dispatch(preview));
 try{assert.equal(b.previewAdaptiveSchedule(policy()).blockedByRunning,p.eventId);await assert.rejects(b.dispatchAdaptive(dispatch(preview)),/BUSY/);}
 finally{assert.equal((await pending).state,'completed');}
 const fresh=b.previewAdaptiveSchedule(policy());f.advance(296000);
 await assert.rejects(b.dispatchAdaptive(dispatch(fresh)),/SCHEDULE_STALE/);assert.equal(b.inspect(q.eventId).state,'approved');
 assert.equal(b.previewAdaptiveSchedule(policy()).selectedEventId,null);
});
test('CLI previews metadata only, rejects piped dispatch, and leaves legacy FIFO unchanged',t=>{
 const f=fixture(t),file=join(f.dir,'policy.json'),cli=fileURLToPath(new URL('../src/unified-mission-cli.mjs',import.meta.url));writeFileSync(file,JSON.stringify(policy()));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},input:'DISPATCH ADAPTIVE no\n',encoding:'utf8',timeout:15000});
 const denied=run('dispatch-adaptive',file);assert.equal(denied.status,1,denied.stderr);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.path),false);
 const a=f.open({clock:Date.now}),p=a.prepare(input('candidate'));a.approve(approval(p));a.close();
 const result=run('adaptive',file);assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).selectedEventId,p.eventId);assert.equal(result.stdout.includes('Synthetic private objective'),false);
 const ordinary=run('run','--once');assert.equal(ordinary.status,0,ordinary.stderr);assert.equal(JSON.parse(ordinary.stdout).state,'completed');
});
