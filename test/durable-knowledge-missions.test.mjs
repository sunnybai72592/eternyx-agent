import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openMemoryStore} from '../src/memory.mjs';
import {openDurableKnowledgeMissions} from '../src/durable-knowledge-missions.mjs';
const scope={actor:'operator',tenant:'local'};
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'durable-knowledge-')),path=join(dir,'missions.sqlite'),memoryPath=join(dir,'memory.sqlite');
 const memoryStore=openMemoryStore(memoryPath),memory=memoryStore.scope(scope),stores=[];let time=1000;
 const reopen=(s=scope)=>{const q=openDurableKnowledgeMissions(path,{mode:'offline-review',memoryStore,scope:s,clock:()=>time});stores.push(q);return q;};
 const n=memory.save({kind:'knowledge',title:'Inventory',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const input={eventId:'first',objective:'Reviewed inventory analysis',objectives:[{id:'a',goal:'numeric_summary',refs:[{id:n.id,revision:n.revision}],query:null,dependsOn:[]}],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 t.after(()=>{for(const q of stores)q.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 return {path,memoryPath,memory,n,input,q:reopen(),reopen,advance:n=>time+=n};
}
test('pending review and verified results survive restart; completed event cannot execute twice',async t=>{
 const {q,reopen,input}=fixture(t),p=q.prepare(input);q.close();
 const b=reopen();assert.deepEqual(b.list()[0],p);
 await assert.rejects(b.execute({...approve(p),confirmation:'wrong'}),/APPROVAL/);
 const done=await b.execute(approve(p));assert.equal(done.state,'completed');assert.equal(done.result.missionResult.tasks[0].receipt.output.sum,10);assert.equal(done.result.externalActions,false);b.close();
 const c=reopen();assert.deepEqual(c.list()[0],done);assert.deepEqual(c.prepare(input),done);await assert.rejects(c.execute(approve(p)),/INACTIVE/);
});
test('cross-connection claim prevents concurrent dispatch and live recovery',async t=>{
 const {q,reopen,input}=fixture(t),p=q.prepare(input),b=reopen(),second=b.prepare({...input,eventId:'second'});
 const running=q.execute(approve(p));assert.equal(b.list()[0].state,'running');
 await assert.rejects(b.execute(approve(second)),/BUSY/);
 assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 assert.throws(()=>q.close(),/BUSY/);assert.equal((await running).state,'completed');
 assert.equal((await b.execute(approve(second))).state,'completed');
});
test('legacy v1 in-flight claim survives migration and approved recovery never retries it',async t=>{
 const {q,reopen,path,memoryPath,input}=fixture(t),p=q.prepare(input);
 const source='import {openMemoryStore} from '+JSON.stringify(new URL('../src/memory.mjs',import.meta.url).href)+';import {openDurableKnowledgeMissions} from '+JSON.stringify(new URL('../src/durable-knowledge-missions.mjs',import.meta.url).href)+';const m=openMemoryStore('+JSON.stringify(memoryPath)+');const q=openDurableKnowledgeMissions('+JSON.stringify(path)+',{mode:"offline-review",memoryStore:m,scope:'+JSON.stringify(scope)+',clock:()=>1000});q.execute('+JSON.stringify(approve(p))+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',timeout:10000});
 assert.equal(child.status,0,child.stderr);
 const legacy=new DatabaseSync(path);try{
  legacy.exec('DROP TABLE mission_approvals; DROP TABLE mission_dead_letters;');
  for(const column of ['lease_until','fence','attempts','next_attempt_at','last_error'])legacy.exec('ALTER TABLE mission_runs DROP COLUMN '+column);
  legacy.exec('PRAGMA user_version=1');
 }finally{legacy.close();}
 const b=reopen();assert.equal(b.list()[0].state,'running');
 assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'yes'}),/RECOVERY_APPROVAL/);
 const interrupted=b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'});assert.equal(interrupted.state,'interrupted');assert.equal(interrupted.result,null);
 await assert.rejects(b.execute(approve(p)),/INACTIVE/);assert.equal(b.prepare(input).state,'interrupted');
 const fresh=b.prepare({...input,eventId:'fresh'});assert.equal((await b.execute(approve(fresh))).state,'completed');
});
test('source revision invalidates persisted review after restart',async t=>{
 const {q,reopen,input,memory,n}=fixture(t),p=q.prepare(input);q.close();
 memory.update(n.id,n.revision,{kind:'knowledge',title:n.title,body:'{"type":"integer-series","unit":"items","values":[99]}'});
 const b=reopen(),d=await b.execute(approve(p));assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('denied expired approval persists clock high-water and cannot resurrect',async t=>{
 const {q,reopen,input,advance}=fixture(t),p=q.prepare(input);advance(300000);
 await assert.rejects(q.execute(approve(p)),/INACTIVE/);q.close();advance(-1);
 const b=reopen();await assert.rejects(b.execute(approve(p)),/INVALID_CLOCK/);advance(1);assert.equal(b.list()[0].state,'expired');
});
test('scope, changed event, cancellation and default lock fail closed',t=>{
 const {q,reopen,input}=fixture(t),p=q.prepare(input);
 assert.throws(()=>reopen({actor:'other',tenant:'local'}),/SCOPE/);assert.throws(()=>openDurableKnowledgeMissions(),/LOCKED/);
 assert.throws(()=>q.prepare({...input,objective:'different'}),/EVENT_CONFLICT/);assert.equal(q.cancel(p.eventId).state,'cancelled');assert.equal(reopen().prepare(input).state,'cancelled');
});
test('tampered receipt rejected on every durable read',async t=>{
 const {q,input,path}=fixture(t),d=await q.execute(approve(q.prepare(input)));d.result.missionResult.tasks[0].receipt.output.sum=99;
 const db=new DatabaseSync(path);try{db.prepare('UPDATE mission_runs SET result=?').run(JSON.stringify(d.result));}finally{db.close();}
 assert.throws(()=>q.list(),/DURABLE_KNOWLEDGE_RESULT/);
});

test('durable approved knowledge claim is consumed once by split dispatch',async t=>{
 const {q,reopen,input}=fixture(t),p=q.prepare(input);
 assert.throws(()=>q.claimApproved(p.eventId),/INACTIVE/);
 q.approve(approve(p));q.close();
 const a=reopen(),b=reopen();
 assert.equal(a.approved().length,1);assert.equal(a.inspect(p.eventId).state,'approved');
 const claim=a.claimApproved(p.eventId);
 assert.equal(claim.eventId,p.eventId);assert.equal(b.inspect(p.eventId).state,'running');
 assert.deepEqual(b.approved(),[]);
 assert.throws(()=>b.claimApproved(p.eventId),/INACTIVE/);
 const done=await a.dispatchClaim(claim);
 assert.equal(done.state,'completed');assert.equal(done.result.missionResult.tasks[0].receipt.output.sum,10);
 await assert.rejects(a.dispatchClaim(claim),/CLAIM_LOST/);
 assert.throws(()=>b.claimApproved(p.eventId),/INACTIVE/);
});
test('direct approved dispatch passes both claim and child and preserves reviewed result',async t=>{
 const {q,input}=fixture(t),p=q.prepare(input);
 q.approve(approve(p));
 const done=await q.dispatchApproved(p.eventId);
 assert.equal(done.state,'completed');assert.equal(done.result.missionResult.tasks[0].receipt.output.sum,10);
 assert.deepEqual(q.approved(),[]);
});
test('stale approved source invalidates without retaining approval or creating worker claim',async t=>{
 const {q,input,memory,n}=fixture(t),p=q.prepare(input);
 q.approve(approve(p));
 memory.update(n.id,n.revision,{kind:'knowledge',title:n.title,body:'{"type":"integer-series","unit":"items","values":[99]}'});
 assert.equal(q.claimApproved(p.eventId),null);
 assert.equal(q.inspect(p.eventId).state,'invalidated');assert.equal(q.inspect(p.eventId).result,null);
 assert.deepEqual(q.approved(),[]);
 assert.throws(()=>q.claimApproved(p.eventId),/INACTIVE/);
});
test('expired approved mission is never advertised or claimed',t=>{
 const {q,input,advance}=fixture(t),p=q.prepare(input);
 q.approve(approve(p));advance(300000);
 assert.deepEqual(q.approved(),[]);assert.equal(q.inspect(p.eventId).state,'expired');
 assert.throws(()=>q.claimApproved(p.eventId),/INACTIVE/);
});
