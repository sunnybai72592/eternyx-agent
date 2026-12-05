import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
const scope={actor:'local-operator',tenant:'local-dataflow'},opts={mode:'local-rehearsal',scope};
const dispatch='DISPATCH_NEXT_APPROVED';
const input=(eventId='one')=>({eventId,plan:{objective:'Combine two verified inputs',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:[30]}},{id:'b',kind:'literal',tool:'math.sum',input:{values:[15]}},{id:'c',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'},{taskId:'b',field:'sum'}]}]}});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const cli=fileURLToPath(new URL('../src/dataflow-queue-cli.mjs',import.meta.url));
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-dataflow-queue-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(clock=()=>now)=>{const h=openDurableDataflow(path,{...opts,clock});handles.push(h);return h;};
 const env={...process.env,ETERNYX_DATAFLOW_QUEUE_PATH:path};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,env,advance:n=>now+=n};
}
test('schema v1 upgrade retains historical records and original pending review hashes',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approval(a.prepare(input('old')))),p=a.prepare(input('pending'));a.close();
 const db=new DatabaseSync(f.path);db.exec('DROP TABLE dataflow_stop_requests; DROP TABLE dataflow_approvals; PRAGMA user_version=1');db.close();
 const b=f.open();assert.deepEqual(b.inspect('old'),done);assert.deepEqual(b.inspect('pending'),p);
 assert.equal(b.approve(approval(p)).state,'approved');assert.equal((await b.dispatchNext(dispatch)).state,'completed');
});
test('unapproved jobs never dispatch; approval persists and is consumed once',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());assert.equal(await a.dispatchNext(dispatch),null);
 await assert.rejects(a.dispatchNext('yes'),/DISPATCH_APPROVAL/);
 assert.throws(()=>a.approve({...approval(p),confirmation:'no'}),/APPROVAL/);
 const queued=a.approve(approval(p));assert.equal(queued.state,'approved');assert.equal(queued.approvedAt,1000);
 assert.throws(()=>a.approve(approval(p)),/INACTIVE/);a.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),queued);
 await assert.rejects(b.execute(approval(p)),/INACTIVE/);
 const done=await b.dispatchNext(dispatch);assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,45);
 assert.equal(await b.dispatchNext(dispatch),null);
});
test('dispatch ordering is approval time then stable submission order',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input('first')),q=a.prepare(input('second')),r=a.prepare(input('third'));
 a.approve(approval(r));f.advance(1);a.approve(approval(q));a.approve(approval(p));
 for(const id of ['third','first','second'])assert.equal((await a.dispatchNext(dispatch)).eventId,id);
});
test('two connections cannot claim concurrently; queued cancellation removes authority',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),q=b.prepare(input('two'));
 a.approve(approval(p));b.approve(approval(q));const pending=a.dispatchNext(dispatch);
 assert.equal(b.inspect('one').state,'running');await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
 assert.equal(b.cancel('two').state,'cancelled');assert.equal((await pending).state,'completed');assert.equal(await a.dispatchNext(dispatch),null);
});
test('approved jobs expire durably at original review deadline and cannot revive',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());f.advance(299999);a.approve(approval(p));f.advance(1);
 assert.equal(await a.dispatchNext(dispatch),null);assert.equal(a.inspect('one').state,'expired');a.close();f.advance(-1);
 const b=f.open();await assert.rejects(b.dispatchNext(dispatch),/CLOCK/);f.advance(1);assert.equal(b.inspect('one').state,'expired');
});
test('malformed persisted approval fails closed before dispatch',async t=>{
 const f=fixture(t),a=f.open();a.approve(approval(a.prepare(input())));a.close();
 const db=new DatabaseSync(f.path);db.prepare('UPDATE dataflow_approvals SET review_hash=?').run('0'.repeat(64));db.close();
 const b=f.open();await assert.rejects(b.dispatchNext(dispatch),/APPROVAL_INTEGRITY/);
});
test('worker CLI rejects piped approval, then separate process dispatches actual approved mission',t=>{
 const f=fixture(t),request=join(f.dir,'plan.json');writeFileSync(request,JSON.stringify(input()));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env:f.env,input:'APPROVE no\n',encoding:'utf8',timeout:15000});
 const denied=run('approve','one');assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.path),false);
 const submitted=run('submit',request);assert.equal(submitted.status,0,submitted.stderr);
 const p=JSON.parse(submitted.stdout),a=f.open(Date.now);a.approve(approval(p));a.close();
 const worker=run('run','--once');assert.equal(worker.status,0,worker.stderr);assert.equal(JSON.parse(worker.stdout).state,'completed');
 const inspected=run('inspect','one');assert.equal(inspected.status,0,inspected.stderr);assert.equal(JSON.parse(inspected.stdout).result.dataflowResult.tasks.at(-1).receipt.output.sum,45);
 const idle=run('run','--once');assert.equal(idle.status,0,idle.stderr);assert.equal(JSON.parse(idle.stdout).state,'idle');
});
test('summary omits all inputs and result values',async t=>{
 const f=fixture(t),a=f.open();a.approve(approval(a.prepare(input())));await a.dispatchNext(dispatch);
 const rows=a.summaries();assert.equal(rows[0].verifiedTasks,3);assert.equal(rows[0].state,'completed');
 assert.deepEqual(Object.keys(rows[0]).sort(),['approvedAt','createdAt','eventId','expiresAt','resultHash','reviewHash','state','verifiedTasks'].sort());
});
test('process exit after queued claim consumes approval and recovery never requeues',async t=>{
 const f=fixture(t),a=f.open();a.approve(approval(a.prepare(input())));a.close();
 const code='import {openDurableDataflow} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openDurableDataflow('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();assert.equal(b.inspect('one').state,'running');assert.equal(b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');assert.equal(await b.dispatchNext(dispatch),null);
});
test('watcher starts idle and stops cleanly on SIGTERM',{timeout:15000},async t=>{
 const f=fixture(t),child=spawn(process.execPath,[cli,'run','--watch'],{env:f.env,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='',signalSent=false;
 child.stderr.on('data',v=>stderr+=v);
 const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
 child.stdout.on('data',v=>{stdout+=v;if(!signalSent&&stdout.includes('"state":"watching"')){signalSent=true;child.kill('SIGTERM');}});
 const status=await done;assert.deepEqual(status,{code:0,signal:null},stderr);assert.ok(stdout.includes('"state":"stopped"'));
});
