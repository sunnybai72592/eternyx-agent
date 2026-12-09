import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openUnifiedMissionQueue,openDurableDataflow} from '../src/durable-dataflow.mjs';

const scope={actor:'local-operator',tenant:'local-unified'},opts={mode:'local-rehearsal',scope};
const input=(eventId='one',kind='native')=>({eventId,kind,plan:{objective:'Private lease fixture',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:[2,3]},...(kind==='conditional'?{when:null}:{})}]}});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const dispatch='DISPATCH_NEXT_APPROVED';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-lease-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(over={})=>{const h=openUnifiedMissionQueue(path,{...opts,clock:()=>now,...over});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});
 return {path,dir,open,advance:n=>now+=n};
}
test('initial durable lease is claim bound, metadata only and survives reopen',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approval(p));
 try{
  const report=b.leaseStatus(),l=report.claims[0];
  assert.deepEqual(l,{eventId:'one',state:'running',heartbeatAt:1000,leaseUntil:11000,heartbeatCount:0,leaseState:'current'});
  assert.equal(report.automaticRetry,false);assert.equal(report.automaticTakeover,false);
  assert.equal(JSON.stringify(report).includes('Private lease fixture'),false);
  assert.equal(Object.hasOwn(l,'claimId'),false);
 }finally{assert.equal((await pending).state,'completed');}
 a.close();b.close();const c=f.open();assert.equal(c.leaseStatus().claims[0].leaseState,'terminal');
});
test('expired live claim blocks another engine, and cannot publish success',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),q=b.prepare(input('two','conditional'));
 b.approve(approval(q));const pending=a.execute(approval(p));
 try{
  f.advance(10000);
  assert.equal(b.leaseStatus().claims[0].leaseState,'stale');
  await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
  assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 }finally{const done=await pending;assert.equal(done.state,'failed');assert.equal(done.result,null);}
 assert.equal((await b.dispatchNext(dispatch)).eventId,q.eventId);
});
test('claim lease cannot extend original review deadline',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());f.advance(299999);
 const pending=a.execute(approval(p));
 try{const l=a.leaseStatus().claims[0];assert.equal(l.leaseUntil,p.manifest.expiresAt);}
 finally{await pending;}
});
test('dead process and stale lease require explicit recovery; no replay',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input()),q=a.prepare(input('two','conditional'));
 a.approve(approval(p));a.approve(approval(q));a.close();
 const code='import {openUnifiedMissionQueue} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openUnifiedMissionQueue('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();f.advance(10000);assert.equal(b.leaseStatus().claims[0].leaseState,'stale');
 await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
 assert.equal(b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');
 assert.equal((await b.dispatchNext(dispatch)).eventId,q.eventId);
 assert.equal(await b.dispatchNext(dispatch),null);
});
test('v4 quiescent upgrade preserves completed receipt and approved work',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approval(a.prepare(input()))),p=a.prepare(input('two'));
 a.approve(approval(p));a.close();
 const db=new DatabaseSync(f.path);db.exec('ALTER TABLE mission_telemetry DROP COLUMN heartbeat_at; ALTER TABLE mission_telemetry DROP COLUMN lease_until; ALTER TABLE mission_telemetry DROP COLUMN heartbeat_count; PRAGMA user_version=4');db.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),done);assert.equal(b.inspect('two').state,'approved');
 assert.equal(b.leaseStatus().claims[0].leaseState,'unmeasured');assert.equal((await b.dispatchNext(dispatch)).state,'completed');
});
test('v4 running claim is not migrated or silently recovered',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());a.approve(approval(p));a.close();
 const code='import {openUnifiedMissionQueue} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openUnifiedMissionQueue('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const db=new DatabaseSync(f.path);db.exec('ALTER TABLE mission_telemetry DROP COLUMN heartbeat_at; ALTER TABLE mission_telemetry DROP COLUMN lease_until; ALTER TABLE mission_telemetry DROP COLUMN heartbeat_count; PRAGMA user_version=4');db.close();
 assert.throws(()=>f.open(),/UNIFIED_LEASE_UPGRADE_BUSY/);
 const check=new DatabaseSync(f.path);try{assert.equal(check.prepare('PRAGMA user_version').get().user_version,4);assert.equal(check.prepare('SELECT state FROM dataflow_runs').get().state,'running');}finally{check.close();}
});
test('inconsistent heartbeat evidence is denied on journal reads',async t=>{
 const f=fixture(t),a=f.open();await a.execute(approval(a.prepare(input())));a.close();
 const db=new DatabaseSync(f.path);db.exec('UPDATE mission_telemetry SET lease_until=lease_until+1');db.close();
 const b=f.open();assert.throws(()=>b.leaseStatus(),/UNIFIED_LEASE_INTEGRITY/);assert.throws(()=>b.inspect('one'),/UNIFIED_LEASE_INTEGRITY/);
});
test('standalone queue remains v3 with no lease API',t=>{
 const f=fixture(t),path=join(f.dir,'standalone.sqlite'),a=openDurableDataflow(path,opts);assert.equal(a.leaseStatus,undefined);a.close();
 const db=new DatabaseSync(path);try{assert.equal(db.prepare('PRAGMA user_version').get().user_version,3);}finally{db.close();}
});
test('lease CLI returns metadata without consuming approved work',t=>{
 const f=fixture(t),a=f.open({clock:Date.now}),p=a.prepare(input());a.approve(approval(p));a.close();
 const cli=new URL('../src/unified-mission-cli.mjs',import.meta.url);
 const r=spawnSync(process.execPath,[decodeURIComponent(cli.pathname),'leases'],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},encoding:'utf8',timeout:15000});
 assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout).claims,[]);
 assert.equal(f.open({clock:Date.now}).inspect('one').state,'approved');
});
