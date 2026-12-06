import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {openObjectiveQueue} from '../src/objective-queue.mjs';

const cli=fileURLToPath(new URL('../src/runtime-cli.mjs',import.meta.url));
const graph={objective:'verify bounded job',tasks:[
 {id:'a',tool:'math.sum',input:{values:[10,20]},dependsOn:[]},
 {id:'b',tool:'math.sum',input:{values:[5,7]},dependsOn:['a']}
]};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-runtime-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const db=join(dir,'queue.sqlite'),file=join(dir,'request.json');
 const env={...process.env,ETERNYX_RUNTIME_QUEUE_PATH:db};
  function launch(args,extraEnv){return spawn(process.execPath,[cli,...args],{env:extraEnv?{...env,...extraEnv}:env,timeout:15000,stdio:['pipe','pipe','pipe']});}
  async function call(args,stdin,extraEnv){
   const child=launch(args,extraEnv);
   let stdout='',stderr='';
   child.stdout.on('data',chunk=>stdout+=chunk);
   child.stderr.on('data',chunk=>stderr+=chunk);
   child.stdin.end(stdin);
   const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
   return {code,stderr,json:stdout.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))};
  }
 async function submit(eventId,input=graph){
  writeFileSync(file,JSON.stringify({eventId,priority:1,graph:input}));
  const r=await call(['submit',file]);assert.equal(r.code,0,r.stderr);return r.json[0];
 }
 return {db,file,env,launch,call,submit,dir};
}
test('isolated browser-independent runner requires exact typed approval, persists verified DAG results, and never runs stock queue work', {timeout:20000},async t=>{
 const {db,call,submit}=fixture(t);
 const review=await submit('runtime-denied');
 const ready=await submit('runtime-approved');
 const q=openObjectiveQueue(db,{mode:'local-rehearsal'});
 try{
  const standard=q.scope({actor:'local-operator',tenant:'local'});
  const manual=standard.submit({eventId:'web-only',priority:2,graph});
  standard.approve({id:manual.id,reviewHash:manual.reviewHash,confirmation:'APPROVE '+manual.reviewHash});
  assert.deepEqual((await call(['run','--once'])).json,[{state:'idle'}]);
  const denied=await call(['approve',review.id],'APPROVE '+ready.reviewHash+'\n');
  assert.equal(denied.code,1);
  assert.equal((await call(['inspect',review.id])).json[0].state,'awaiting_review');
  const approved=await call(['approve',ready.id],'APPROVE '+ready.reviewHash+'\n');
  assert.equal(approved.code,0,approved.stderr);
  assert.equal(approved.json.at(-1).state,'approved');
  const first=await call(['run','--once']);
  assert.equal(first.code,0,first.stderr);
  assert.equal(first.json[0].id,ready.id);
  assert.equal(first.json[0].verifiedTasks,2);
  assert.deepEqual((await call(['run','--once'])).json,[{state:'idle'}]);
  assert.equal(standard.inspect(manual.id).state,'approved');
  const complete=(await call(['inspect',ready.id])).json[0];
  assert.equal(complete.state,'completed');
  assert.equal(complete.result.externalActions,false);
  assert.deepEqual(complete.result.tasks.map(x=>[x.id,x.state,x.receipt.output.sum]),[['a','verified',30],['b','verified',12]]);
 }finally{q.close();}
});
test('watch picks up approval from another process and exits deliberately without a browser', {timeout:20000,skip:process.platform==='win32'},async t=>{
 const {launch,call,submit}=fixture(t),review=await submit('runtime-watch');
 const child=launch(['run','--watch']);child.stdin.end();
 const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
 let output='',errors='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
 const poll=async predicate=>{
  for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,30));}
  assert.fail('Watch did not reach expected state: '+errors);
 };
 await poll(()=>output.includes('"state":"watching"'));
 const approved=await call(['approve',review.id],'APPROVE '+review.reviewHash+'\n');
 assert.equal(approved.code,0,approved.stderr);
 await poll(()=>output.includes('"state":"completed"'));
 child.kill('SIGTERM');assert.equal(await done,0,errors);
 assert.ok(output.includes('"state":"stopped"'));
 assert.equal((await call(['inspect',review.id])).json[0].result.tasks.length,2);
});
test('unsupported tools and non-private queues fail closed', {timeout:15000},async t=>{
 const {call,file,dir}=fixture(t);
 writeFileSync(file,JSON.stringify({eventId:'unsupported',priority:1,graph:{objective:'unsupported',tasks:[{id:'x',tool:'unsupported',input:{},dependsOn:[]}]}}));
 assert.equal((await call(['submit',file])).code,1);
 if(process.platform!=='win32'){
  chmodSync(dir,0o755);
  assert.match((await call(['run','--once'])).stderr,/RUNTIME_QUEUE_DIRECTORY_NOT_PRIVATE/);
 }
});

test('expired approval does not run after the worker starts', {timeout:15000},async t=>{
 const {db,call}=fixture(t);
 let now=Date.now()-600000;
 const old=openObjectiveQueue(db,{mode:'local-rehearsal',clock:()=>now});
 let id;
 try{
  const scoped=old.scope({actor:'local-operator',tenant:'local-background'});
  const record=scoped.submit({eventId:'expired-runtime',priority:2,graph});id=record.id;
  now++;
  scoped.approve({id,reviewHash:record.reviewHash,confirmation:'APPROVE '+record.reviewHash});
 }finally{old.close();}
 if(process.platform!=='win32')chmodSync(db,0o600);
 const idle=await call(['run','--once']);assert.equal(idle.code,0,idle.stderr);assert.deepEqual(idle.json,[{state:'idle'}]);
 const record=(await call(['inspect',id])).json[0];
 assert.equal(record.state,'expired');
 assert.equal(record.result,null);
});

test('the supervised command runs an approved objective in a separate worker process', {timeout:20000},async t=>{
 const {db,call,submit}=fixture(t);
 const review=await submit('supervised-cli');
 const approved=await call(['approve',review.id],'APPROVE '+review.reviewHash+'\n');
 assert.equal(approved.code,0,approved.stderr);
 const run=await call(['supervise']);
 assert.equal(run.code,0,run.stderr);
 assert.equal(run.json[0].id,review.id);
 assert.equal(run.json[0].state,'completed');
 assert.equal(run.json[0].verifiedTasks,2);
 // Every verified task left a durable checkpoint behind.
 const checkpoints=await call(['checkpoints',review.id]);
 assert.equal(checkpoints.code,0,checkpoints.stderr);
 assert.deepEqual(checkpoints.json[0].map(c=>c.taskId),['a','b']);
 assert.ok(checkpoints.json[0].every(c=>c.threadId>0));
});

test('a crash leaves an interrupted objective that only a reviewed resume continues', {timeout:25000},async t=>{
 const {db,call,submit,env}=fixture(t);
 const review=await submit('supervised-crash');
 const approved=await call(['approve',review.id],'APPROVE '+review.reviewHash+'\n');
 assert.equal(approved.code,0,approved.stderr);
 const crashed=await call(['supervise'],undefined,{ETERNYX_RUNTIME_FAULT:'crash-after-checkpoint'});
 assert.equal(crashed.code,0,crashed.stderr);
 // The crashed run is interrupted, not completed and not retried.
 const interrupted=(await call(['inspect',review.id])).json[0];
 assert.equal(interrupted.state,'interrupted');
 assert.equal(interrupted.result,null);
 // Nothing runs again without a fresh, explicit review.
 const idle=await call(['supervise']);
 assert.equal(idle.code,0,idle.stderr);
 assert.deepEqual(idle.json,[{state:'idle'}]);
 assert.equal((await call(['inspect',review.id])).json[0].state,'interrupted');
 // The first task stayed durable.
 const checkpoints=await call(['checkpoints',review.id]);
 assert.deepEqual(checkpoints.json[0].map(c=>c.taskId),['a']);
 // A resume needs the exact typed confirmation.
 const denied=await call(['resume',review.id],'RESUME '+'0'.repeat(64)+'\n');
 assert.equal(denied.code,1);
 assert.match(denied.stderr,/RUNTIME_CONFIRMATION_DENIED|OBJECTIVE_APPROVAL_REQUIRED/);
 const resumed=await call(['resume',review.id],'RESUME '+review.reviewHash+'\n');
 assert.equal(resumed.code,0,resumed.stderr);
 assert.equal(resumed.json.at(-1).state,'approved');
 // The resumed run only executes the missing task and settles durably.
 const done=await call(['supervise']);
 assert.equal(done.code,0,done.stderr);
 assert.equal(done.json[0].state,'completed');
 const complete=(await call(['inspect',review.id])).json[0];
 assert.equal(complete.state,'completed');
 assert.deepEqual(complete.result.tasks.map(x=>[x.id,x.receipt.output.sum]),[['a',30],['b',12]]);
});
