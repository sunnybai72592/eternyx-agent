import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
import {durableOperatorScope,runDurableOperator,verifyDurableRecord} from '../src/durable-dataflow-operator.mjs';
const plan=()=>JSON.parse(readFileSync(new URL('../examples/native-dataflow.json',import.meta.url),'utf8'));
const opts={mode:'local-rehearsal',scope:durableOperatorScope};
const cli=fileURLToPath(new URL('../src/durable-dataflow-cli.mjs',import.meta.url));
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'durable-console-')),path=join(dir,'runs.sqlite'),handles=[];
 const open=()=>{const s=openDurableDataflow(path,opts);handles.push(s);return s;};
 const call=(store,action,eventId,extra={})=>runDurableOperator({mode:'local-rehearsal',store,action,eventId,...extra});
 t.after(()=>{for(const s of handles)s.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,path,open,call};
}
test('prepare, inspect, review, list, filter and status survive restart without revealing inputs in summaries',async t=>{
 const f=fixture(t),a=f.open(),p=await f.call(a,'prepare','one',{plan:plan()});
 assert.equal(p.state,'awaiting_review');assert.equal(p.taskCount,4);assert.ok(!JSON.stringify(p).includes('alpha'));a.close();
 const b=f.open();assert.deepEqual(await f.call(b,'inspect','one'),p);
 assert.equal((await f.call(b,'review','one')).manifest.dataflow.plan.tasks.length,4);
 assert.deepEqual(await f.call(b,'list'),[p]);assert.deepEqual(await f.call(b,'list',undefined,{state:'completed'}),[]);
 assert.equal((await f.call(b,'status')).remaining,15);
 await assert.rejects(f.call(b,'list',undefined,{state:'unknown'}),/INVALID_STATE/);
 assert.deepEqual(await f.call(b,'prepare','one',{plan:plan()}),p);
});
test('exact approval executes real dependent workers, export and independent reopen verification',async t=>{
 const f=fixture(t),a=f.open();await f.call(a,'prepare','one',{plan:plan()});
 await assert.rejects(f.call(a,'execute','one',{review:()=> 'APPROVE'}),/EXACT_CONFIRMATION_REQUIRED/);
 const done=await f.call(a,'execute','one',{review:(view,command)=>{
  assert.equal(JSON.parse(view).eventId,'one');assert.match(command,/^APPROVE [a-f0-9]{64}$/);return command;
 }});
 assert.equal(done.state,'completed');a.close();
 const b=f.open(),record=await f.call(b,'export','one');
 assert.deepEqual(record.result.dataflowResult.tasks.at(-1).receipt.output,{count:2,sum:93,min:45,max:48});
 assert.equal(verifyDurableRecord(record).executionProven,false);
 assert.equal((await f.call(b,'status')).counts.completed,1);
 await assert.rejects(f.call(b,'execute','one',{review:(_,c)=>c}),/INACTIVE_EVENT/);
 const tampered=structuredClone(record);tampered.result.dataflowResult.tasks.at(-1).task.input.values[0]++;
 assert.throws(()=>verifyDurableRecord(tampered),/INVALID_DURABLE_RECORD/);
 const changed=structuredClone(record);changed.manifest.expiresAt++;
 assert.throws(()=>verifyDurableRecord(changed),/INVALID_DURABLE_RECORD/);
});
test('cancel is review-bound, wrong input preserves pending review and terminal state cannot be reused',async t=>{
 const f=fixture(t),a=f.open();const p=await f.call(a,'prepare','one',{plan:plan()});
 await assert.rejects(f.call(a,'export','one'),/INVALID_DURABLE_RECORD/);
 await assert.rejects(f.call(a,'cancel','one',{review:()=> 'CANCEL wrong'}),/EXACT_CONFIRMATION_REQUIRED/);
 assert.equal((await f.call(a,'inspect','one')).state,'awaiting_review');
 const r=await f.call(a,'cancel','one',{review:(_,c)=>{assert.equal(c,'CANCEL '+p.reviewHash);return c;}});
 assert.equal(r.state,'cancelled');
 await assert.rejects(f.call(a,'execute','one',{review:(_,c)=>c}),/INACTIVE_EVENT/);
 await assert.rejects(runDurableOperator({store:a,action:'list'}),/LOCKED/);
});
test('dead subprocess recovery requires exact event review, never retries the interrupted mission',async t=>{
 const f=fixture(t),a=f.open(),p=await f.call(a,'prepare','one',{plan:plan()});a.close();
 const code='import {openDurableDataflow} from '+JSON.stringify(new URL('../src/durable-dataflow.mjs',import.meta.url).href)+';const s=openDurableDataflow('+JSON.stringify(f.path)+','+JSON.stringify(opts)+');s.execute('+JSON.stringify({eventId:'one',reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash})+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=f.open();assert.equal((await f.call(b,'inspect','one')).state,'running');
 await assert.rejects(f.call(b,'recover','one',{review:()=> 'RECOVER'}),/EXACT_CONFIRMATION_REQUIRED/);
 const recovered=await f.call(b,'recover','one',{review:(_,c)=>{assert.equal(c,'RECOVER '+p.reviewHash);return c;}});
 assert.equal(recovered.state,'interrupted');
 await assert.rejects(f.call(b,'execute','one',{review:(_,c)=>c}),/INACTIVE_EVENT/);
 assert.equal((await f.call(b,'status')).automaticRetry,false);
});
test('separate CLI processes prepare/list/inspect, refuse piped authority and verify exported file offline',async t=>{
 const f=fixture(t),file=join(f.dir,'plan.json');
 writeFileSync(file,JSON.stringify(plan()));
 const run=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',input:'APPROVE\n',timeout:15000});
 const cmd=(...args)=>run('--local-rehearsal',f.path,...args);
 assert.equal(cmd('status').status,1);assert.equal(existsSync(f.path),false);
 assert.equal(cmd('prepare','one',file).status,0);
 assert.equal(JSON.parse(cmd('list','awaiting_review').stdout).length,1);
 for(const action of ['execute','cancel','recover'])assert.equal(cmd(action,'one').status,1);
 const a=f.open();assert.equal((await f.call(a,'inspect','one')).state,'awaiting_review');
 await f.call(a,'execute','one',{review:(_,c)=>c});a.close();
 const exported=cmd('export','one');assert.equal(exported.status,0,exported.stderr);
 writeFileSync(file,exported.stdout);const verified=run('--verify',file);
 assert.equal(verified.status,0,verified.stderr);assert.equal(JSON.parse(verified.stdout).consistent,true);
 writeFileSync(file,'x'.repeat(2*1024*1024+1));assert.equal(run('--verify',file).status,1);
});
