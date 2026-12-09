import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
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
test('single existing lease is shared and status exposes no payload or claim id',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approval(p));
 try{
  const report=b.leaseStatus();
  assert.deepEqual(report.claims,[{eventId:'one',state:'running',leaseUntil:61000,leaseState:'current',attempts:1}]);
  assert.equal(report.heartbeatMs,20000);assert.equal(report.automaticTakeover,false);
  assert.equal(JSON.stringify(report).includes('Private lease fixture'),false);
  assert.equal(Object.hasOwn(report.claims[0],'claimId'),false);
 }finally{assert.equal((await pending).state,'completed');}
 a.close();b.close();assert.deepEqual(f.open().leaseStatus().claims,[]);
});
test('stale live worker blocks another engine and cannot publish success',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),q=b.prepare(input('two','conditional'));
 b.approve(approval(q));const pending=a.execute(approval(p));
 try{
  f.advance(60000);
  assert.equal(b.leaseStatus().claims[0].leaseState,'stale');
  await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
  assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 }finally{const done=await pending;assert.equal(done.state,'failed');assert.equal(done.result,null);}
 assert.equal((await b.dispatchNext(dispatch)).eventId,q.eventId);
});
test('split claim cannot start after expiry or revive an expired lease',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());a.approve(approval(p));const claim=a.claimApproved(p.eventId);
 f.advance(60000);
 assert.throws(()=>a.renewLease({eventId:p.eventId,claimId:claim.id}),/LEASE_EXPIRED/);
 const done=await a.dispatchClaim(claim);
 assert.equal(done.state,'failed');assert.equal(done.result,null);
 assert.deepEqual(a.leaseStatus().claims,[]);
});
test('valid renewal uses existing claim and caps original review deadline',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());f.advance(250000);a.approve(approval(p));
 const c=a.claimApproved(p.eventId);
 assert.equal(a.leaseStatus().claims[0].leaseUntil,p.manifest.expiresAt);
 f.advance(20000);
 assert.throws(()=>a.renewLease({eventId:p.eventId,claimId:'wrong'}),/CLAIM_LOST/);
 const renewed=a.renewLease({eventId:p.eventId,claimId:c.id});
 assert.equal(renewed.leaseUntil,p.manifest.expiresAt);assert.equal(renewed.fence,1);
 assert.equal((await a.dispatchClaim(c)).state,'completed');
});
test('healthy split claim renews same persisted lease before expiry',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input());a.approve(approval(p));const c=a.claimApproved(p.eventId);
 f.advance(20000);
 assert.equal(a.renewLease({eventId:p.eventId,claimId:c.id}).leaseUntil,81000);
 assert.equal(b.leaseStatus().claims[0].leaseUntil,81000);
 f.advance(45000);
 assert.equal((await a.dispatchClaim(c)).state,'completed');
});
test('dead process remains exclusive until explicit recovery',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input()),q=a.prepare(input('two','conditional'));
 a.approve(approval(p));a.approve(approval(q));a.close();
 const code='import {openUnifiedMissionQueue} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openUnifiedMissionQueue('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();f.advance(60000);
 assert.equal(b.leaseStatus().claims[0].leaseState,'stale');await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
 assert.equal(b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');
 assert.equal((await b.dispatchNext(dispatch)).eventId,q.eventId);assert.equal(await b.dispatchNext(dispatch),null);
});
test('main v5 migration preserves terminal receipt and approved work',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approval(a.prepare(input()))),p=a.prepare(input('two'));
 a.approve(approval(p));a.close();
 const db=new DatabaseSync(f.path);db.exec('DROP TABLE dataflow_dead_letters');for(const col of ['lease_until','fence','attempts','next_attempt_at','last_error'])db.exec('ALTER TABLE dataflow_runs DROP COLUMN '+col);db.exec('PRAGMA user_version=4');db.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),done);assert.equal(b.inspect('two').state,'approved');
 assert.deepEqual(b.leaseStatus().claims,[]);assert.equal((await b.dispatchNext(dispatch)).state,'completed');
});
test('standalone retains main v5 schema without unified telemetry API',t=>{
 const f=fixture(t),path=join(f.dir,'standalone.sqlite'),a=openDurableDataflow(path,opts);
 assert.equal(a.leaseStatus,undefined);assert.equal(typeof a.renewLease,'function');a.close();
 const db=new DatabaseSync(path);try{assert.equal(db.prepare('PRAGMA user_version').get().user_version,5);}finally{db.close();}
});
test('lease CLI does not consume approved work',t=>{
 const f=fixture(t),a=f.open({clock:Date.now}),p=a.prepare(input());a.approve(approval(p));a.close();
 const cli=fileURLToPath(new URL('../src/unified-mission-cli.mjs',import.meta.url));
 const r=spawnSync(process.execPath,[cli,'leases'],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},encoding:'utf8',timeout:15000});
 assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout).claims,[]);
 assert.equal(f.open({clock:Date.now}).inspect('one').state,'approved');
});
