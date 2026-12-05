import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openUnifiedMissionQueue,openDurableDataflow,openDurableConditionalMissions} from '../src/durable-dataflow.mjs';
import {verifyUnifiedMissionRecord} from '../src/unified-mission-verification.mjs';
const scope={actor:'local-operator',tenant:'local-unified'},opts={mode:'local-rehearsal',scope},dispatch='DISPATCH_NEXT_APPROVED';
const ref=taskId=>({taskId,field:'sum'});
const literal=(id,n)=>({id,kind:'literal',tool:'math.sum',input:{values:[n]}});
const native=(eventId='native')=>({eventId,kind:'native',plan:{objective:'Compute native total',tasks:[literal('a',30),literal('b',15),{id:'total',kind:'derived',tool:'math.sum',refs:[ref('a'),ref('b')]}]}});
const conditional=(eventId='conditional',n=39)=>({eventId,kind:'conditional',plan:{objective:'Select verified branch',tasks:[{...literal('a',n),when:null},{...literal('high',10),when:{ref:ref('a'),op:'gte',value:40}},{...literal('low',7),when:{ref:ref('a'),op:'lt',value:40}},{id:'total',kind:'exclusive-join',tool:'math.sum',refs:[ref('high'),ref('low')],when:null}]}});
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-unified-')),path=join(dir,'queue.sqlite'),handles=[];let now=1000;
 const open=(over={})=>{const h=openUnifiedMissionQueue(path,{...opts,clock:()=>now,...over});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,path,open,advance:n=>now+=n};
}
test('one persistent queue selects correct engine for both kinds and verifies after reopening',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native()),q=a.prepare(conditional());
 a.approve(approval(p));a.approve(approval(q));a.close();
 const b=f.open(),x=await b.dispatchNext(dispatch),y=await b.dispatchNext(dispatch);
 assert.equal(x.state,'completed');assert.equal(y.state,'completed');
 assert.equal(x.result.dataflowResult.tasks.at(-1).receipt.output.sum,45);assert.equal(y.result.dataflowResult.tasks.at(-1).receipt.output.sum,7);
 b.close();const c=f.open();assert.deepEqual(c.inspect('native'),x);assert.deepEqual(c.inspect('conditional'),y);
 assert.equal(verifyUnifiedMissionRecord(x,scope,p.reviewHash),true);assert.equal(verifyUnifiedMissionRecord(y,scope,q.reviewHash),true);
});
test('explicit kind admission rejects mismatched plans and unknown kinds without inserting records',t=>{
 const f=fixture(t),a=f.open();assert.throws(()=>a.prepare({...native(),kind:'shell'}),/KIND_DENIED/);
 assert.throws(()=>a.prepare({...native(),kind:'conditional'}),/BRANCH_/);
 assert.throws(()=>a.prepare({...conditional(),kind:'native'}),/DATAFLOW_/);
 const {kind,...missing}=native();assert.throws(()=>a.prepare(missing),/KIND_DENIED/);
 assert.equal(a.status().retained,0);
});
test('event identity and exact approval cannot cross engine kinds',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native('same')),q=a.prepare(conditional('other'));
 assert.throws(()=>a.prepare(conditional('same')),/EVENT_CONFLICT/);
 assert.throws(()=>a.approve({...approval(p),eventId:q.eventId}),/APPROVAL/);
 a.approve(approval(p));assert.throws(()=>a.approve(approval(p)),/INACTIVE/);
 assert.equal((await a.dispatchNext(dispatch)).eventId,'same');assert.equal(await a.dispatchNext(dispatch),null);
});
test('shared approval ordering and metadata-only capacity/status',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native('first')),q=a.prepare(conditional('second')),r=a.prepare(native('third'));
 a.approve(approval(q));f.advance(1);a.approve(approval(r));a.approve(approval(p));
 assert.deepEqual(a.status().byKind,{native:2,conditional:1});assert.equal(a.status().counts.approved,3);
 for(const id of ['second','first','third'])assert.equal((await a.dispatchNext(dispatch)).eventId,id);
 const rows=a.summaries();assert.equal(rows[1].kind,'conditional');assert.equal(rows[1].verifiedTasks,3);assert.equal(rows[1].skippedTasks,1);
 assert.equal(rows[0].verifiedTasks,3);assert.equal(rows[0].skippedTasks,0);assert.equal(Object.hasOwn(rows[0],'manifest'),false);
 assert.equal(a.status().remaining,13);
});
test('one shared execution claim excludes cross-kind dispatch and running stop is fenced',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(native()),q=b.prepare(conditional());
 a.approve(approval(p));b.approve(approval(q));const pending=a.dispatchNext(dispatch);
 try{
  await assert.rejects(b.dispatchNext(dispatch),/BUSY/);
  const stop=b.requestStop({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'STOP '+p.reviewHash});
  assert.equal(stop.state,'running');assert.equal(b.status().stopRequested,1);
 }finally{const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);}
 assert.equal((await b.dispatchNext(dispatch)).eventId,'conditional');
});
test('queued cancellation and original expiration apply across kinds',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native()),q=a.prepare(conditional());a.approve(approval(p));a.approve(approval(q));
 assert.equal(a.cancel(p.eventId).state,'cancelled');f.advance(300000);assert.equal(await a.dispatchNext(dispatch),null);
 assert.equal(a.inspect(q.eventId).state,'expired');assert.equal(a.status().counts.cancelled,1);assert.equal(a.status().counts.expired,1);
});
test('separate database identities and scope preserve standalone stores',t=>{
 const f=fixture(t),a=f.open();a.prepare(native());a.close();
 assert.throws(()=>openDurableDataflow(f.path,opts),/FOREIGN_DB/);assert.throws(()=>openDurableConditionalMissions(f.path,opts),/FOREIGN_DB/);
 assert.throws(()=>f.open({scope:{actor:'other',tenant:'local-unified'}}),/SCOPE_OR_CONFIG/);
 for(const [i,factory] of [openDurableDataflow,openDurableConditionalMissions].entries()){
  const path=join(f.dir,'old'+i+'.sqlite');factory(path,opts).close();assert.throws(()=>openUnifiedMissionQueue(path,opts),/FOREIGN_DB/);
 }
 assert.throws(()=>openUnifiedMissionQueue(),/LOCKED/);
});
test('anchored verification rejects forged engine receipt and incorrect anchor',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(conditional()),done=await a.execute(approval(p));assert.equal(done.state,'completed');
 assert.equal(verifyUnifiedMissionRecord(done,scope,'0'.repeat(64)),false);
 const fake=structuredClone(done),digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 fake.result.dataflowResult.tasks.find(t=>t.id==='high').guard.actual=45;
 const {resultHash,...inner}=fake.result.dataflowResult;fake.result.dataflowResult.resultHash=digest(inner);
 const {resultHash:outer,...body}=fake.result;fake.result.resultHash=digest(body);
 assert.equal(verifyUnifiedMissionRecord(fake,scope,p.reviewHash),false);a.close();
 const db=new DatabaseSync(f.path);db.prepare('UPDATE dataflow_runs SET result=?').run(JSON.stringify(fake.result));db.close();
 assert.throws(()=>f.open().inspect('conditional'),/DURABLE_DATAFLOW_RESULT/);
});
test('actual lost process blocks both kinds until explicit recovery without replay',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(native()),q=a.prepare(conditional());a.approve(approval(p));a.approve(approval(q));a.close();
 const code='import {openUnifiedMissionQueue} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const q=openUnifiedMissionQueue('+JSON.stringify(f.path)+',{...'+JSON.stringify(opts)+',clock:()=>1000});q.dispatchNext("DISPATCH_NEXT_APPROVED");process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();await assert.rejects(b.dispatchNext(dispatch),/BUSY/);assert.equal(b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');
 assert.equal((await b.dispatchNext(dispatch)).eventId,q.eventId);assert.equal(await b.dispatchNext(dispatch),null);
});
test('unified CLI denies piped approvals and actual subprocess dispatches both kinds',t=>{
 const f=fixture(t),cli=fileURLToPath(new URL('../src/unified-mission-cli.mjs',import.meta.url));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_UNIFIED_QUEUE_PATH:f.path},input:'APPROVE no\n',encoding:'utf8',timeout:15000});
 const denied=run('approve','native');assert.equal(denied.status,1);assert.match(denied.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(f.path),false);
 for(const input of [native(),conditional()]){
  const file=join(f.dir,input.eventId+'.json');writeFileSync(file,JSON.stringify(input));const result=run('submit',file);assert.equal(result.status,0,result.stderr);
  const a=f.open({clock:Date.now});a.approve(approval(JSON.parse(result.stdout)));a.close();
 }
 for(const kind of ['native','conditional']){const result=run('run','--once');assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).kind,kind);}
 const result=run('status');assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).counts.completed,2);
});
