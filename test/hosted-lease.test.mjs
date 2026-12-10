import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openHostedLease} from '../src/hosted-lease.mjs';
import {DatabaseSync} from 'node:sqlite';

const cli=fileURLToPath(new URL('../src/hosted-lease-cli.mjs',import.meta.url));
const root=fileURLToPath(new URL('../',import.meta.url));

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-lease-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function lease(t,overrides={}){
  const dir=fixture(t);
  const s=openHostedLease(join(dir,'lease.sqlite'),{mode:'local-rehearsal',...overrides});
  t.after(()=>s.close());
  return s;
}

test('the lease store is locked outside a local rehearsal',()=>{
  assert.throws(()=>openHostedLease('/tmp/x.sqlite',{mode:'locked'}),/LEASE_LOCKED/);
  assert.throws(()=>openHostedLease('relative.sqlite',{mode:'local-rehearsal'}),/INVALID_LEASE_CONFIG/);
  assert.throws(()=>openHostedLease('/tmp/x.sqlite\0',{mode:'local-rehearsal'}),/INVALID_LEASE_CONFIG/);
});

test('a lease name and a holder are validated rather than normalised',t=>{
  const s=lease(t);
  assert.throws(()=>s.acquire('bad name','host-a',60000),/INVALID_LEASE_NAME/);
  assert.throws(()=>s.acquire('queue:objectives','host a',60000),/INVALID_LEASE_HOLDER/);
  assert.throws(()=>s.acquire('queue:objectives','host-a',0),/INVALID_LEASE_TTL/);
  assert.throws(()=>s.acquire('queue:objectives','host-a',60000.5),/INVALID_LEASE_TTL/);
});

test('the first acquisition takes fence one and records the holder',t=>{
  const s=lease(t);
  const claim=s.acquire('queue:objectives','host-a',60000);
  assert.equal(claim.fence,1);
  assert.equal(claim.holder,'host-a');
  assert.equal(claim.state,'held');
  assert.ok(claim.expiresAt>0);
  assert.equal(s.inspect('queue:objectives').holder,'host-a');
});

test('a live lease is exclusive: a second host is refused, not served',t=>{
  const s=lease(t);
  s.acquire('queue:objectives','host-a',60000);
  assert.throws(()=>s.acquire('queue:objectives','host-b',60000),/LEASE_HELD/);
  // The refused host did not take the lease over.
  assert.equal(s.inspect('queue:objectives').holder,'host-a');
  assert.equal(s.inspect('queue:objectives').fence,1);
  // A different lease name is a different resource.
  assert.equal(s.acquire('queue:other','host-b',60000).fence,1);
});

test('only the fence holder may renew or release',t=>{
  const s=lease(t);
  s.acquire('queue:objectives','host-a',60000);
  assert.throws(()=>s.renew('queue:objectives','host-b',1,60000),/LEASE_FENCE_LOST/);
  assert.throws(()=>s.renew('queue:objectives','host-a',9,60000),/LEASE_FENCE_LOST/);
  assert.throws(()=>s.release('queue:objectives','host-b',1),/LEASE_FENCE_LOST/);
  assert.throws(()=>s.release('queue:objectives','host-a',9),/LEASE_FENCE_LOST/);
  // The holder may renew and release.
  assert.ok(s.renew('queue:objectives','host-a',1,60000)>0);
  assert.equal(s.release('queue:objectives','host-a',1).state,'released');
  assert.equal(s.inspect('queue:objectives').state,'released');
  assert.equal(s.inspect('queue:objectives').expires_at,null);
});

test('the fence is monotonic across reacquisition and takeover',t=>{
  let now=1000000;
  const s=lease(t,{clock:()=>now});
  assert.equal(s.acquire('queue:objectives','host-a',60000).fence,1);
  s.release('queue:objectives','host-a',1);
  assert.equal(s.acquire('queue:objectives','host-b',60000).fence,2);
  // A live lease is not taken over; only an expired one is.
  assert.throws(()=>s.acquire('queue:objectives','host-c',60000),/LEASE_HELD/);
  now+=120000;
  s.expireDue();
  assert.equal(s.acquire('queue:objectives','host-c',60000).fence,3);
  // The host that was taken over is fenced out for good.
  assert.throws(()=>s.renew('queue:objectives','host-b',2,60000),/LEASE_FENCE_LOST/);
  assert.throws(()=>s.release('queue:objectives','host-b',2),/LEASE_FENCE_LOST/);
  assert.equal(s.inspect('queue:objectives').holder,'host-c');
});

test('an expired lease cannot be renewed back to life',t=>{
  let now=1000000;
  const s=lease(t,{clock:()=>now});
  s.acquire('queue:objectives','host-a',1000);
  now+=2000;
  assert.throws(()=>s.renew('queue:objectives','host-a',1,1000),/LEASE_EXPIRED/);
});

test('expiry is explicit and recorded, never silent',t=>{
  let now=1000000;
  const s=lease(t,{clock:()=>now});
  s.acquire('queue:objectives','host-a',1000);
  now+=2000;
  const reaped=s.expireDue();
  assert.equal(reaped.expired,1);
  assert.equal(s.inspect('queue:objectives').state,'released');
  assert.ok(s.events(50).some(e=>e.kind==='expired'));
  // Reaping is idempotent.
  assert.equal(s.expireDue().expired,0);
});

test('the lease event chain is hash chained and verifies',t=>{
  const s=lease(t);
  s.acquire('queue:objectives','host-a',60000);
  s.renew('queue:objectives','host-a',1,60000);
  s.release('queue:objectives','host-a',1);
  const events=s.events(50);
  assert.equal(events.length,3);
  assert.deepEqual(events.map(e=>e.kind).sort(),['acquired','released','renewed']);
  assert.equal(s.verify().valid,true);
  assert.equal(s.verify().entries,3);
  // A rewritten history is detectable. The event log itself is append only,
  // so a rewrite has to come through the chain head, and the head check is
  // what catches it.
  const dir=fixture(t);
  const path=join(dir,'tampered.sqlite');
  const a=openHostedLease(path,{mode:'local-rehearsal'});
  a.acquire('queue:objectives','host-a',60000);
  a.close();
  const db=new DatabaseSync(path);
  db.exec("UPDATE lease_meta SET head_hash='ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'");
  db.close();
  const b=openHostedLease(path,{mode:'local-rehearsal'});
  try{
    assert.equal(b.verify().valid,false);
    assert.equal(b.verify().reason,'HEAD_HASH_MISMATCH');
  }finally{b.close();}
});

test('the event log is append only',t=>{
  const dir=fixture(t);
  const path=join(dir,'lease.sqlite');
  const s=openHostedLease(path,{mode:'local-rehearsal'});
  s.acquire('queue:objectives','host-a',60000);
  s.close();
  const db=new DatabaseSync(path);
  assert.throws(()=>db.exec("UPDATE lease_events SET kind='renewed' WHERE seq=1"),/LEASE_APPEND_ONLY/);
  assert.throws(()=>db.exec("DELETE FROM lease_events WHERE seq=1"),/LEASE_APPEND_ONLY/);
  db.close();
});

test('the holders view names the current holder of every lease',t=>{
  const s=lease(t);
  s.acquire('queue:objectives','host-a',60000);
  s.acquire('queue:other','host-b',60000);
  const holders=s.holders();
  assert.equal(holders.length,2);
  assert.deepEqual(holders.map(h=>h.holder).sort(),['host-a','host-b']);
  assert.ok(holders.every(h=>h.state==='held'));
});

test('a clock that goes backwards is refused',t=>{
  let now=2000;
  const s=lease(t,{clock:()=>now});
  s.acquire('queue:objectives','host-a',60000);
  now=1000;
  assert.throws(()=>s.acquire('queue:other','host-b',60000),/INVALID_CLOCK/);
});

test('the operator CLI reads the store and refuses an unknown command',t=>{
  const dir=fixture(t);
  const path=join(dir,'lease.sqlite');
  const s=openHostedLease(path,{mode:'local-rehearsal'});
  s.acquire('queue:objectives','host-a',60000);
  s.close();
  const run=(args)=>new Promise(resolve=>{
    const child=spawn(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_HOSTED_LEASE_PATH:path},stdio:['ignore','pipe','pipe']});
    let out='',err='';
    child.stdout.on('data',d=>out+=d);
    child.stderr.on('data',d=>err+=d);
    child.on('close',code=>resolve({code,out,err}));
  });
  return run(['holders']).then(async r=>{
    assert.equal(r.code,0);
    assert.equal(JSON.parse(r.out)[0].holder,'host-a');
    const verified=await run(['verify']);
    assert.equal(JSON.parse(verified.out).valid,true);
    const bad=await run(['nope']);
    assert.equal(bad.code,1);
    assert.match(bad.err,/INVALID_LEASE_COMMAND/);
  });
});

test('the hosted candidate carries the reviewed posture',()=>{
  const candidate=readFileSync(join(root,'db','hosted-lease-candidate.sql'),'utf8');
  assert.match(candidate,/CREATE SCHEMA eternyx_agent_lease;/);
  assert.match(candidate,/REVOKE ALL ON SCHEMA eternyx_agent_lease FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(candidate,/ALTER TABLE eternyx_agent_lease.leases FORCE ROW LEVEL SECURITY;/);
  assert.match(candidate,/ALTER TABLE eternyx_agent_lease.lease_events FORCE ROW LEVEL SECURITY;/);
  assert.match(candidate,/REVOKE ALL ON ALL FUNCTIONS IN SCHEMA eternyx_agent_lease FROM PUBLIC, anon, authenticated, service_role;/);
  // Cross-host exclusion is enforced by the schema, not only by the caller.
  assert.match(candidate,/pg_advisory_xact_lock/);
  assert.match(candidate,/FOR UPDATE/);
  // The append-only guarantee lives in the schema.
  assert.match(candidate,/LEASE_APPEND_ONLY/);
});

test('the generated hosted migration contains the lease schema',()=>{
  const path=join(root,'supabase','migrations','20260106000300_cross_host_lease.sql');
  assert.equal(existsSync(path),true);
  const migration=readFileSync(path,'utf8');
  assert.match(migration,/CREATE FUNCTION eternyx_agent_lease.acquire/);
  assert.match(migration,/CREATE FUNCTION eternyx_agent_lease.renew/);
  assert.match(migration,/CREATE FUNCTION eternyx_agent_lease.release/);
  assert.match(migration,/FORCE ROW LEVEL SECURITY/);
  // The Supabase CLI applies the file inside one transaction, so the
  // candidate's own transaction control must be gone.
  assert.equal(migration.includes('BEGIN;'),false);
  assert.equal(migration.includes('COMMIT;'),false);
  const rollback=readFileSync(join(root,'supabase','rollback','20260106000300_cross_host_lease.down.sql'),'utf8');
  assert.match(rollback,/DROP SCHEMA IF EXISTS eternyx_agent_lease CASCADE;/);
});

test('the acceptance script proves the cross-host rules on PostgreSQL',()=>{
  const acceptance=readFileSync(join(root,'db','hosted-lease-acceptance.sql'),'utf8');
  assert.match(acceptance,/LEASE_HELD/);
  assert.match(acceptance,/LEASE_FENCE_LOST/);
  assert.match(acceptance,/LEASE_EXPIRED/);
  assert.match(acceptance,/eternyx_agent_lease.verify_chain/);
});
