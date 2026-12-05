import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,chmodSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
const scope={actor:'owner',tenant:'local'};
const opts={mode:'local-rehearsal',scope};
const input=(eventId='one')=>({eventId,plan:{objective:'Verified combined total',tasks:[
 {id:'a',kind:'literal',tool:'math.sum',input:{values:[10,20]}},
 {id:'b',kind:'literal',tool:'math.sum',input:{values:[12,3]}},
 {id:'total',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'},{taskId:'b',field:'sum'}]}
]}});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t,options={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-durable-dataflow-')),path=join(dir,'runs.sqlite'),handles=[];let time=1000;
 const open=(over={})=>{const h=openDurableDataflow(path,{...opts,...options,clock:()=>time,...over});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});return {dir,path,open,advance:n=>time+=n};
}
test('exact pending review and verified downstream results survive separate database opens',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());a.close();
 const b=f.open();assert.deepEqual(b.inspect('one'),p);
 await assert.rejects(b.execute({...approve(p),confirmation:'wrong'}),/APPROVAL/);
 const done=await b.execute(approve(p));assert.equal(done.state,'completed');
 assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,45);
 assert.deepEqual(done.result.dataflowResult.tasks.at(-1).task.input.values,[30,15]);b.close();
 const c=f.open();assert.deepEqual(c.inspect('one'),done);assert.deepEqual(c.prepare(input()),done);
 await assert.rejects(c.execute(approve(p)),/INACTIVE/);
});
test('cross-connection claims exclude concurrent execution and live recovery',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(input()),q=b.prepare(input('two'));
 const pending=a.execute(approve(p));assert.equal(b.inspect('one').state,'running');
 await assert.rejects(b.execute(approve(q)),/BUSY/);
 assert.throws(()=>b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 assert.throws(()=>a.close(),/BUSY/);assert.equal((await pending).state,'completed');assert.equal((await b.execute(approve(q))).state,'completed');
});
test('actual process loss leaves a committed claim; explicit recovery never retries',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());a.close();
 const code='import {openDurableDataflow} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openDurableDataflow('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.execute('+JSON.stringify(approve(p))+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();assert.equal(b.inspect('one').state,'running');
 assert.throws(()=>b.recover({eventId:'one',confirmation:'yes'}),/RECOVERY_APPROVAL/);
 const recovered=b.recover({eventId:'one',confirmation:'MARK_DEAD_OWNER_INTERRUPTED'});assert.equal(recovered.state,'interrupted');assert.equal(recovered.result,null);
 await assert.rejects(b.execute(approve(p)),/INACTIVE/);assert.equal(b.prepare(input()).state,'interrupted');
 const fresh=b.prepare(input('fresh'));assert.equal((await b.execute(approve(fresh))).state,'completed');
});
test('expiry persists across denied execution and backwards clock cannot resurrect approval',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());f.advance(300000);
 await assert.rejects(a.execute(approve(p)),/INACTIVE/);a.close();f.advance(-1);
 const b=f.open();await assert.rejects(b.execute(approve(p)),/CLOCK/);f.advance(1);assert.equal(b.inspect('one').state,'expired');
});
test('semantic receipt forgery denied even when downstream and wrapper hashes are rewritten',async t=>{
 const f=fixture(t),a=f.open(),done=await a.execute(approve(a.prepare(input())));assert.equal(done.state,'completed');a.close();
 const fake=structuredClone(done.result),last=fake.dataflowResult.tasks.at(-1),digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 last.task.input.values=[30,16];last.receipt.inputHash=digest(last.task.input);last.receipt.output.sum=46;last.receipt.outputHash=digest(last.receipt.output);
 const {resultHash:old,...child}=fake.dataflowResult;fake.dataflowResult.resultHash=digest(child);
 const {resultHash:old2,...body}=fake;fake.resultHash=digest(body);
 const db=new DatabaseSync(f.path);db.prepare('UPDATE dataflow_runs SET result=?').run(JSON.stringify(fake));db.close();
 assert.throws(()=>f.open().inspect('one'),/DURABLE_DATAFLOW_RESULT/);
});
test('scope, configuration, cancellation and event conflict remain durable',t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(input());
 assert.throws(()=>f.open({scope:{actor:'other',tenant:'local'}}),/SCOPE_OR_CONFIG/);
 assert.throws(()=>f.open({timeoutMs:100}),/SCOPE_OR_CONFIG/);
 const changed=input();changed.plan.tasks[0].input.values=[9];assert.throws(()=>a.prepare(changed),/EVENT_CONFLICT/);
 assert.equal(a.cancel(p.eventId).state,'cancelled');assert.equal(f.open().prepare(input()).state,'cancelled');
 assert.throws(()=>openDurableDataflow(),/LOCKED/);
});
test('private path, symlink, shared file and foreign database rejected',t=>{
 const f=fixture(t),foreign=join(f.dir,'foreign.sqlite');writeFileSync(foreign,'',{mode:0o600});
 const db=new DatabaseSync(foreign);db.exec('CREATE TABLE other(x)');db.close();assert.throws(()=>openDurableDataflow(foreign,opts),/FOREIGN_DB/);
 const link=join(f.dir,'link.sqlite');symlinkSync(foreign,link);assert.throws(()=>openDurableDataflow(link,opts),/PRIVATE_FILE/);
 chmodSync(foreign,0o644);assert.throws(()=>openDurableDataflow(foreign,opts),/PRIVATE_FILE/);
 chmodSync(f.dir,0o755);assert.throws(()=>f.open(),/PRIVATE_DIRECTORY/);chmodSync(f.dir,0o700);
});
test('failed worker wave stores no partial result',async t=>{
 const f=fixture(t,{timeoutMs:1}),a=f.open(),p=a.prepare(input()),done=await a.execute(approve(p));
 assert.equal(done.state,'failed');assert.equal(done.result,null);assert.equal(f.open().inspect('one').state,'failed');
});
