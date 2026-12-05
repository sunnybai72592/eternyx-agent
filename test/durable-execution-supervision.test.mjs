import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {openDurableDataflow,openDurableConditionalMissions} from '../src/durable-dataflow.mjs';
const scope={actor:'operator',tenant:'local'},opts={mode:'local-rehearsal',scope},dispatch='DISPATCH_NEXT_APPROVED';
const input=(eventId='one',conditional=false)=>({eventId,plan:{objective:'Supervised worker mission',tasks:Array.from({length:8},(_,i)=>i===0?{id:'t0',kind:'literal',tool:'math.sum',input:{values:[1]},...(conditional?{when:null}:{})}:{id:'t'+i,kind:'derived',tool:'math.sum',refs:[{taskId:'t'+(i-1),field:'sum'}],...(conditional?{when:null}:{})})}});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const stop=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'STOP '+r.reviewHash});
function fixture(t,conditional=false){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-stop-')),path=join(dir,'jobs.sqlite'),handles=[];let time=1000;
 const factory=conditional?openDurableConditionalMissions:openDurableDataflow;
 const open=()=>{const h=factory(path,{...opts,clock:()=>time});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});
 return {path,open,advance:n=>time+=n};
}
test('v2 to v3 migration preserves exact completed and queued records',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approve(a.prepare(input('old')))),queued=a.approve(approve(a.prepare(input('queued'))));a.close();
 const db=new DatabaseSync(f.path);db.exec('DROP TABLE dataflow_stop_requests; PRAGMA user_version=2');db.close();
 const b=f.open();assert.deepEqual(b.inspect('old'),done);assert.deepEqual(b.inspect('queued'),queued);
 assert.equal((await b.dispatchNext(dispatch)).state,'completed');
});
for(const conditional of [false,true])test((conditional?'conditional':'native')+' running cancellation retains claim until worker drain and discards outputs',async t=>{
 const f=fixture(t,conditional),a=f.open(),b=f.open(),p=a.prepare(input('one',conditional)),q=b.prepare(input('two',conditional));
 a.approve(approve(p));b.approve(approve(q));const pending=a.dispatchNext(dispatch);
 try{
  const requested=b.requestStop(stop(p));assert.equal(requested.state,'running');assert.equal(requested.stopRequestedAt,1000);
  assert.equal(b.summaries()[0].stopRequestedAt,1000);
  await assert.rejects(b.dispatchNext(dispatch),/BUSY/);assert.throws(()=>a.close(),/BUSY/);
 }finally{const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);}
 assert.equal(b.inspect('one').state,'cancelled');assert.equal((await b.dispatchNext(dispatch)).state,'completed');
});
test('wrong stop hash or command does not cancel real computation',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approve(p));
 try{
  assert.throws(()=>b.requestStop({...stop(p),reviewHash:'0'.repeat(64)}),/STOP_APPROVAL/);
  assert.throws(()=>b.requestStop({...stop(p),confirmation:'STOP no'}),/STOP_APPROVAL/);
  assert.equal(b.inspect('one').stopRequestedAt,undefined);
 }finally{assert.equal((await pending).state,'completed');}
});
test('request is idempotent and durable across connection reopen',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approve(p));
 try{
  const first=b.requestStop(stop(p));b.close();f.advance(1);
  const c=f.open();assert.deepEqual(c.requestStop(stop(p)),first);
 }finally{assert.equal((await pending).state,'cancelled');}
});
test('pending and terminal records cannot be stopped; existing pending cancellation unchanged',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());assert.throws(()=>a.requestStop(stop(p)),/INACTIVE/);
 assert.equal(a.cancel('one').state,'cancelled');assert.throws(()=>a.requestStop(stop(p)),/INACTIVE/);
 const q=a.prepare(input('two'));assert.equal((await a.execute(approve(q))).state,'completed');
 assert.throws(()=>a.requestStop(stop(q)),/INACTIVE/);
});
test('durable cancellation after real process loss does not falsely claim termination; recovery never retries',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());a.approve(approve(p));a.close();
 const code='import {openDurableDataflow} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openDurableDataflow('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();assert.equal(b.requestStop(stop(p)).state,'running');b.close();
 const c=f.open();assert.equal(c.inspect('one').stopRequestedAt,1000);
 assert.equal(c.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');assert.equal(await c.dispatchNext(dispatch),null);
});
test('tampered stop request claim fails closed on every journal read',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approve(p));
 try{
  b.requestStop(stop(p));const db=new DatabaseSync(f.path);
  try{
   const old=db.prepare('SELECT claim_id FROM dataflow_stop_requests').get().claim_id;
   db.prepare('UPDATE dataflow_stop_requests SET claim_id=?').run('forged');
   assert.throws(()=>b.inspect('one'),/STOP_INTEGRITY/);
   db.prepare('UPDATE dataflow_stop_requests SET claim_id=?').run(old);
  }finally{db.close();}
 }finally{assert.equal((await pending).state,'cancelled');}
});
test('cancel request never releases live owner recovery fence',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),pending=a.execute(approve(p));
 try{b.requestStop(stop(p));assert.throws(()=>b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);}
 finally{assert.equal((await pending).state,'cancelled');}
});
test('both operator executables reject noninteractive running-stop commands',t=>{
 for(const [name,key] of [['dataflow-queue-cli.mjs','ETERNYX_DATAFLOW_QUEUE_PATH'],['conditional-queue-cli.mjs','ETERNYX_CONDITIONAL_QUEUE_PATH']]){
  const f=fixture(t),cli=fileURLToPath(new URL('../src/'+name,import.meta.url));
  const run=spawnSync(process.execPath,[cli,'stop','one'],{env:{...process.env,[key]:f.path},input:'STOP anything\n',encoding:'utf8',timeout:10000});
  assert.equal(run.status,1,run.stderr);assert.match(run.stderr,/INTERACTIVE_REQUIRED/);
 }
});
