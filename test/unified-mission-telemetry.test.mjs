import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openUnifiedMissionQueue,openDurableDataflow} from '../src/durable-dataflow.mjs';
const scope={actor:'local-operator',tenant:'local-unified'},opts={mode:'local-rehearsal',scope};
const dispatch='DISPATCH_NEXT_APPROVED';
const input=(eventId='one',conditional=false)=>({eventId,kind:conditional?'conditional':'native',plan:{objective:'Private fixture',tasks:[
 {id:'a',kind:'literal',tool:'math.sum',input:{values:[40]},...(conditional?{when:null}:{})},
 {id:'b',kind:'literal',tool:'math.sum',input:{values:[5]},...(conditional?{when:{ref:{taskId:'a',field:'sum'},op:'lt',value:40}}:{})}
]}});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const policy={order:'fifo',maxTasks:8,maxPlanBytes:65536,maxWorkUnits:512,maxForecastMs:300000,reserveMs:250};
function fixture(t,over={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-telemetry-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(extra={})=>{const h=openUnifiedMissionQueue(path,{...opts,clock:()=>now,...over,...extra});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,advance:n=>now+=n};
}
function stripSchedulerSchema(db){
 db.exec('DROP TABLE dataflow_dead_letters');
 for(const column of ['lease_until','fence','attempts','next_attempt_at','last_error'])db.exec('ALTER TABLE dataflow_runs DROP COLUMN '+column);
}
test('v3 upgrade preserves prior receipts and marks historical measurements unavailable',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approval(a.prepare(input())));a.close();
 const db=new DatabaseSync(f.path);stripSchedulerSchema(db);db.exec('DROP TABLE mission_telemetry; PRAGMA user_version=3');db.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),done);const v=b.telemetry();
 assert.equal(v.measuredClaims,0);assert.deepEqual(v.unmeasuredTerminal,[{eventId:'one',kind:'native',state:'completed'}]);
 assert.equal(v.byKind.native.elapsedMs.median,null);
});
test('actual native and conditional worker outcomes persist measured elapsed and task counts',async t=>{
 const f=fixture(t),a=f.open();
 for(const q of [input(),input('branch',true)])assert.equal((await a.execute(approval(a.prepare(q)))).state,'completed');
 const v=a.telemetry();assert.equal(v.measuredClaims,2);assert.equal(v.byKind.native.verifiedTasks,2);
 assert.equal(v.byKind.conditional.verifiedTasks,1);assert.equal(v.byKind.conditional.skippedTasks,1);
 for(const sample of v.samples){assert.ok(Number.isSafeInteger(sample.elapsedMs)&&sample.elapsedMs>=0);assert.equal(sample.dispatchMode,'direct');assert.equal(sample.queueWaitMs,null);}
 a.close();assert.deepEqual(f.open().telemetry(),v);
});
test('queue wait and reviewed scheduling digest are recorded from the actual claim',async t=>{
 const f=fixture(t),a=f.open();a.approve(approval(a.prepare(input())));f.advance(250);
 const p=a.previewSchedule(policy),done=await a.dispatchScheduled({policy:p.policy,scheduleHash:p.scheduleHash,confirmation:'DISPATCH '+p.scheduleHash});
 const s=a.telemetry().samples[0];assert.equal(done.state,'completed');assert.equal(s.dispatchMode,'reviewed-schedule');assert.equal(s.scheduleHash,p.scheduleHash);assert.equal(s.queueWaitMs,250);assert.equal(s.resultHash,done.result.resultHash);
});
test('FIFO telemetry and deterministic per-kind aggregates expose no mission payload',async t=>{
 const f=fixture(t),a=f.open();
 for(const [id,wait] of [['a',10],['b',30]]){a.approve(approval(a.prepare(input(id))));f.advance(wait);assert.equal((await a.dispatchNext(dispatch)).state,'completed');}
 const r=a.telemetry();assert.deepEqual(r.byKind.native.queueWaitMs,{samples:2,min:10,median:20,max:30});
 assert.equal(r.samples[0].dispatchMode,'fifo');assert.equal(r.samples[0].scheduleHash,null);
 assert.equal(JSON.stringify(r).includes('Private fixture'),false);assert.equal(Object.hasOwn(r.samples[0],'claimId'),false);
 const {reportHash,...body}=r;assert.equal(reportHash,createHash('sha256').update(JSON.stringify(body)).digest('hex'));
});
test('running observation and cooperative stop retain correct terminal outcome',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approval(p));
 try{const v=b.telemetry().samples[0];assert.equal(v.outcome,'running');assert.equal(v.elapsedMs,null);b.requestStop({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'STOP '+p.reviewHash});}
 finally{assert.equal((await pending).state,'cancelled');}
 const v=b.telemetry();assert.equal(v.byKind.native.cancelled,1);assert.equal(v.samples[0].resultHash,null);assert.ok(Number.isSafeInteger(v.samples[0].elapsedMs));
});
test('worker timeout records failure without fabricated result',async t=>{
 const f=fixture(t,{timeoutMs:1}),a=f.open(),done=await a.execute(approval(a.prepare(input())));
 assert.equal(done.state,'failed');const v=a.telemetry();assert.equal(v.byKind.native.failed,1);assert.equal(v.samples[0].resultHash,null);assert.equal(v.byKind.native.completedElapsedMs.samples,0);
});
test('v4 upgrade preserves a dead process claim and recovery never invents elapsed execution',async t=>{
 const f=fixture(t),a=f.open();a.approve(approval(a.prepare(input())));a.close();
 const code='import {openUnifiedMissionQueue} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openUnifiedMissionQueue('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const legacy=new DatabaseSync(f.path);try{stripSchedulerSchema(legacy);legacy.exec('PRAGMA user_version=4');}finally{legacy.close();}
 const b=f.open();assert.equal(b.telemetry().samples[0].outcome,'running');f.advance(100);
 b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'});const v=b.telemetry();assert.equal(v.byKind.native.interrupted,1);assert.equal(v.samples[0].elapsedMs,null);assert.equal(v.samples[0].finishedAt,1100);
});
test('tampered telemetry outcome or result binding is denied on journal reads',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approval(a.prepare(input())));assert.equal(done.state,'completed');a.close();
 const db=new DatabaseSync(f.path);db.prepare("UPDATE mission_telemetry SET result_hash=?").run('0'.repeat(64));db.close();
 const b=f.open();assert.throws(()=>b.telemetry(),/TELEMETRY_INTEGRITY/);assert.throws(()=>b.inspect('one'),/TELEMETRY_INTEGRITY/);
});
test('unexecuted cancellation and expiry do not create samples',t=>{
 const f=fixture(t),a=f.open();a.prepare(input());a.cancel('one');a.prepare(input('two'));f.advance(300000);
 assert.equal(a.telemetry().measuredClaims,0);assert.equal(a.inspect('two').state,'expired');
});
test('standalone schema v3 upgrades to v5 without enabling telemetry or losing receipts',async t=>{
 const f=fixture(t),path=join(f.dir,'legacy.sqlite'),options={...opts,clock:()=>1000};
 const {kind,...request}=input(),old=openDurableDataflow(path,options);
 const done=await old.execute(approval(old.prepare(request)));assert.equal(done.state,'completed');old.close();
 const db=new DatabaseSync(path);try{stripSchedulerSchema(db);db.exec('PRAGMA user_version=3');}finally{db.close();}
 const migrated=openDurableDataflow(path,options);
 try{assert.deepEqual(migrated.inspect('one'),done);assert.equal(migrated.telemetry,undefined);}
 finally{migrated.close();}
 const check=new DatabaseSync(path);try{
  assert.equal(check.prepare('PRAGMA user_version').get().user_version,5);
  assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='mission_telemetry'").get().n,0);
 }finally{check.close();}
});
test('separate CLI returns persisted metadata-only telemetry with no implicit dispatch',async t=>{
 const f=fixture(t),a=f.open({clock:Date.now});assert.equal((await a.execute(approval(a.prepare(input())))).state,'completed');a.approve(approval(a.prepare(input('pending'))));a.close();
 const cli=fileURLToPath(new URL('../src/unified-mission-cli.mjs',import.meta.url));
 const r=spawnSync(process.execPath,[cli,'telemetry'],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},encoding:'utf8',timeout:15000});
 assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).measuredClaims,1);
 assert.equal(f.open({clock:Date.now}).inspect('pending').state,'approved');
});
