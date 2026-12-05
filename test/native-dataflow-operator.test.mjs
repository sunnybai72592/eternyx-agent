import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {runDataflowOperator,verifyOperatorRecord,terminalJson} from '../src/native-dataflow-operator.mjs';
const plan=()=>JSON.parse(readFileSync(new URL('../examples/native-dataflow.json',import.meta.url),'utf8'));
const run=(review,p=plan())=>runDataflowOperator({mode:'local-rehearsal',plan:p,review});

test('operator reviews an exact plan and executes actual multi-level workers',async()=>{
 const result=await run((manifest,command)=>{
  const m=JSON.parse(manifest);
  assert.equal(m.plan.tasks.length,4);assert.match(command,/^APPROVE [a-f0-9]{64}$/);
  return command;
 });
 assert.equal(result.state,'completed');
 const {record}=result;
 assert.deepEqual(record.result.tasks.at(-1).receipt.output,{count:2,sum:93,min:45,max:48});
 assert.equal(verifyOperatorRecord(record).consistent,true);
 assert.equal(verifyOperatorRecord(record).executionProven,false);
 const tamper=structuredClone(record);tamper.result.tasks.at(-1).task.input.values[0]=99;
 assert.throws(()=>verifyOperatorRecord(tamper),/OPERATOR_INVALID_RECORD/);
});
test('wrong exact approval cancels, locked mode denies, invalid plan never reaches approval',async()=>{
 assert.deepEqual(await run(()=> 'APPROVE'),{state:'cancelled',record:null});
 await assert.rejects(runDataflowOperator({plan:plan(),review:()=>{throw Error('unexpected');}}),/OPERATOR_LOCKED/);
 const invalid=plan();invalid.tasks.at(-1).refs[0].taskId='missing';
 await assert.rejects(run(()=>{throw Error('unexpected');},invalid),/DATAFLOW_INVALID_REFERENCE/);
});
test('review display is escaped and detached from caller mutation',async()=>{
 const p=plan();p.objective='Example \u202e \u001b';
 const result=await run((view,command)=>{
  assert.ok(!view.includes('\u202e'));assert.ok(!view.includes('\u001b'));
  assert.equal(JSON.parse(view).plan.objective,p.objective);
  p.tasks[0].input.values=[1000];
  return command;
 },p);
 assert.equal(result.record.result.tasks[0].receipt.output.sum,45);
 assert.equal(terminalJson({x:'\u202e'}).includes('\\u202e'),true);
});
test('CLI denies piped execution and verifies a portable record without running again',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'dataflow-cli-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'input.json'),cli=fileURLToPath(new URL('../src/native-dataflow-cli.mjs',import.meta.url));
 writeFileSync(file,JSON.stringify(plan()));
 const exec=(mode)=>spawnSync(process.execPath,[cli,mode,file],{encoding:'utf8',input:'APPROVE\n'});
 let r=exec('--local-rehearsal');assert.equal(r.status,1);assert.equal(r.stdout,'');
 const result=await run((_,c)=>c);
 writeFileSync(file,JSON.stringify(result.record));r=exec('--verify');
 assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).taskCount,4);
 writeFileSync(file,'x'.repeat(2*1024*1024+1));r=exec('--verify');assert.equal(r.status,1);assert.equal(r.stdout,'');
});
