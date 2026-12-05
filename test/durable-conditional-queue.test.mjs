import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openDurableConditionalMissions,openDurableDataflow} from '../src/durable-dataflow.mjs';
import {verifyDurableConditionalRecord} from '../src/durable-conditional-verification.mjs';
const scope={actor:'local-operator',tenant:'local-conditional'},opts={mode:'local-rehearsal',scope},dispatch='DISPATCH_NEXT_APPROVED';
const ref=taskId=>({taskId,field:'sum'});
const lit=(id,n,when=null)=>({id,kind:'literal',tool:'math.sum',input:{values:[n]},when});
const input=(eventId='one',n=45)=>({eventId,plan:{objective:'Reviewed branch selection',tasks:[
 lit('source',n),lit('high',10,{ref:ref('source'),op:'gte',value:40}),lit('low',7,{ref:ref('source'),op:'lt',value:40}),
 {id:'join',kind:'exclusive-join',tool:'math.sum',refs:[ref('high'),ref('low')],when:null}
]}});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-cond-queue-')),path=join(dir,'jobs.sqlite'),handles=[];let now=1000;
 const open=(clock=()=>now)=>{const h=openDurableConditionalMissions(path,{...opts,clock});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,advance:n=>now+=n};
}
test('separate database identity preserves existing native dataflow store',t=>{
 const f=fixture(t),a=f.open();a.prepare(input());a.close();
 assert.throws(()=>openDurableDataflow(f.path,opts),/FOREIGN_DB/);
 const old=join(f.dir,'native.sqlite'),b=openDurableDataflow(old,opts);b.close();
 assert.throws(()=>openDurableConditionalMissions(old,opts),/FOREIGN_DB/);
 assert.throws(()=>openDurableConditionalMissions(),/LOCKED/);
});
test('pending and approved conditional reviews survive reopen with no implicit execution',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());assert.equal(await a.dispatchNext(dispatch),null);a.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),p);
 assert.throws(()=>b.approve({...approve(p),confirmation:'no'}),/APPROVAL/);
 const queued=b.approve(approve(p));b.close();
 const c=f.open();assert.deepEqual(c.inspect('one'),queued);
 const done=await c.dispatchNext(dispatch);assert.equal(done.state,'completed');assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,10);
 assert.equal(await c.dispatchNext(dispatch),null);assert.equal(verifyDurableConditionalRecord(done,scope,p.reviewHash),true);
});
test('both branches run through durable queue and retain distinct decision evidence',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input('high')),q=a.prepare(input('low',39));
 a.approve(approve(p));a.approve(approve(q));
 const x=await a.dispatchNext(dispatch),y=await a.dispatchNext(dispatch);
 assert.equal(x.result.dataflowResult.tasks.at(-1).receipt.output.sum,10);
 assert.equal(y.result.dataflowResult.tasks.at(-1).receipt.output.sum,7);
 assert.equal(y.result.dataflowResult.tasks.find(t=>t.id==='high').reason,'guard-false');
 a.close();const b=f.open();assert.deepEqual(b.inspect('low'),y);
 assert.equal(b.summaries()[0].verifiedTasks,3);assert.equal(b.summaries()[0].skippedTasks,1);
});
test('one-use queue approval, deterministic order and event conflict',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input()),q=a.prepare(input('two'));
 a.approve(approve(q));f.advance(1);a.approve(approve(p));
 assert.throws(()=>a.approve(approve(p)),/INACTIVE/);
 assert.throws(()=>a.prepare(input('one',2)),/EVENT_CONFLICT/);
 assert.equal((await a.dispatchNext(dispatch)).eventId,'two');assert.equal((await a.dispatchNext(dispatch)).eventId,'one');
});
test('cross-connection exclusion and cancellation revoke queued authority',async t=>{
 const f=fixture(t),a=f.open(),b=f.open();a.approve(approve(a.prepare(input())));b.approve(approve(b.prepare(input('two'))));
 const pending=a.dispatchNext(dispatch);assert.equal(b.inspect('one').state,'running');
 await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
 assert.equal(b.cancel('two').state,'cancelled');assert.equal((await pending).state,'completed');assert.equal(await a.dispatchNext(dispatch),null);
});
test('expiry persists and clock rollback denies resurrected approvals',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());f.advance(299999);a.approve(approve(p));f.advance(1);
 assert.equal(await a.dispatchNext(dispatch),null);a.close();f.advance(-1);
 const b=f.open();await assert.rejects(b.dispatchNext(dispatch),/CLOCK/);f.advance(1);assert.equal(b.inspect('one').state,'expired');
});
test('actual interrupted process consumes its approval and explicit recovery never retries',async t=>{
 const f=fixture(t),a=f.open();a.approve(approve(a.prepare(input())));a.close();
 const code='import {openDurableConditionalMissions} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openDurableConditionalMissions('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();assert.equal(b.inspect('one').state,'running');assert.throws(()=>b.recover({eventId:'one',confirmation:'yes'}),/RECOVERY_APPROVAL/);
 assert.equal(b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');assert.equal(await b.dispatchNext(dispatch),null);
});
test('independent anchor and durable semantic checks reject rehashed branch evidence',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input()),done=await a.execute(approve(p));assert.equal(done.state,'completed');
 assert.equal(verifyDurableConditionalRecord(done,scope,'0'.repeat(64)),false);
 const fake=structuredClone(done),hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 fake.result.dataflowResult.tasks.find(t=>t.id==='low').guard.actual=39;
 const {resultHash,...child}=fake.result.dataflowResult;fake.result.dataflowResult.resultHash=hash(child);
 const {resultHash:outer,...body}=fake.result;fake.result.resultHash=hash(body);
 assert.equal(verifyDurableConditionalRecord(fake,scope,p.reviewHash),false);a.close();
 const db=new DatabaseSync(f.path);db.prepare('UPDATE dataflow_runs SET result=?').run(JSON.stringify(fake.result));db.close();
 assert.throws(()=>f.open().inspect('one'),/DURABLE_DATAFLOW_RESULT/);
});
test('ambiguous exclusive join fails closed without persistent partial evidence',async t=>{
 const f=fixture(t),a=f.open(),bad=input();bad.plan.tasks[2].when.op='gte';
 a.approve(approve(a.prepare(bad)));const d=await a.dispatchNext(dispatch);assert.equal(d.state,'failed');assert.equal(d.result,null);
});
test('CLI denies piped approval and separate worker executes approved conditional mission',t=>{
 const f=fixture(t),path=join(f.dir,'request.json'),cli=fileURLToPath(new URL('../src/conditional-queue-cli.mjs',import.meta.url));
 writeFileSync(path,JSON.stringify(input()));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_CONDITIONAL_QUEUE_PATH:f.path},input:'APPROVE no\n',encoding:'utf8',timeout:15000});
 const denied=run('approve','one');assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.path),false);
 const prepared=run('submit',path);assert.equal(prepared.status,0,prepared.stderr);
 const p=JSON.parse(prepared.stdout),a=f.open(Date.now);a.approve(approve(p));a.close();
 const worker=run('run','--once');assert.equal(worker.status,0,worker.stderr);assert.deepEqual(JSON.parse(worker.stdout).verifiedTasks,3);
 const inspected=run('inspect','one');assert.equal(inspected.status,0,inspected.stderr);assert.equal(JSON.parse(inspected.stdout).result.dataflowResult.skippedCount,1);
});
