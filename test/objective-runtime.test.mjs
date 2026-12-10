import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openObjectiveRuntime} from '../src/objective-runtime.mjs';
import {runObjective} from '../src/long-horizon-runner.mjs';

const cli=fileURLToPath(new URL('../src/objective-runtime-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};
const bounds={maxSteps:4,maxStepMs:1000,maxTotalMs:60000,maxToolCalls:20};

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-runtime-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function runtime(t,overrides={}){
  const dir=fixture(t);
  const r=openObjectiveRuntime(join(dir,'runtime.sqlite'),{mode:'offline-review',scope,...overrides});
  t.after(()=>r.close());
  return r;
}
function openRun(r,overrides={}){
  return r.openRun({objective:'verify the sum',criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}],bounds,plan:{step:1},...overrides});
}
function commitStep(r,runId,id,overrides={}){
  return r.commit(runId,{id,kind:'act',plannedAgainst:r.stateHash(runId),plan:{do:id},result:{status:'completed',receipts:[],refusals:[],toolCalls:0},...overrides});
}

test('the runtime is locked outside offline review',()=>{
  assert.throws(()=>openObjectiveRuntime('/tmp/x.sqlite',{mode:'locked',scope}),/RUNTIME_LOCKED/);
  assert.throws(()=>openObjectiveRuntime('/tmp/x.sqlite',{mode:'offline-review',scope:null}),/INVALID_RUNTIME_SCOPE/);
  assert.throws(()=>openObjectiveRuntime('relative.sqlite',{mode:'offline-review',scope}),/INVALID_RUNTIME_CONFIG/);
});

test('the success criteria are fixed when the run opens',t=>{
  const r=runtime(t);
  const run=openRun(r);
  assert.equal(run.state,'open');
  assert.equal(run.stepCount,0);
  assert.equal(run.criteria.length,1);
  // A run with no criteria has nothing to be judged against.
  assert.throws(()=>r.openRun({objective:'x',criteria:[],bounds,plan:{}}),/INVALID_RUN_REQUEST/);
});

test('a step is committed against the state it was planned against',t=>{
  const r=runtime(t);
  const run=openRun(r);
  const committed=commitStep(r,run.id,'s1');
  assert.equal(committed.seq,1);
  assert.equal(r.state(run.id).run.stepCount,1);
  // The same step id cannot be committed twice.
  assert.throws(()=>commitStep(r,run.id,'s1'),/STEP_ID_REUSED/);
});

test('a stale step is rejected rather than recorded',t=>{
  const r=runtime(t);
  const run=openRun(r);
  const stale=r.stateHash(run.id);
  commitStep(r,run.id,'s1');
  // The state moved on, so the old digest no longer matches.
  assert.throws(()=>r.commit(run.id,{id:'s2',kind:'act',plannedAgainst:stale,plan:{},result:{toolCalls:0}}),/STEP_IS_STALE/);
  assert.equal(r.state(run.id).run.stepCount,1);
});

test('the budgets are enforced before a step, not after',t=>{
  const r=runtime(t);
  const run=openRun(r,{bounds:{...bounds,maxSteps:1}});
  assert.deepEqual(r.canStep(run.id).allowed,true);
  commitStep(r,run.id,'s1');
  const blocked=r.canStep(run.id);
  assert.equal(blocked.allowed,false);
  assert.equal(blocked.reason,'STEP_BUDGET_EXCEEDED');
  // The runtime refuses the commit too.
  assert.throws(()=>commitStep(r,run.id,'s2'),/STEP_BUDGET_EXCEEDED/);
});

test('the tool-call budget is enforced',t=>{
  const r=runtime(t);
  const run=openRun(r,{bounds:{...bounds,maxToolCalls:1}});
  assert.throws(()=>commitStep(r,run.id,'s1',{result:{status:'completed',receipts:[],refusals:[],toolCalls:2}}),/TOOL_BUDGET_EXCEEDED/);
});

test('the wall-clock budget is enforced',t=>{
  const r=runtime(t);
  const run=openRun(r,{bounds:{...bounds,maxStepMs:1000,maxTotalMs:1500}});
  commitStep(r,run.id,'s1');
  assert.equal(r.canStep(run.id).allowed,false);
  assert.equal(r.canStep(run.id).reason,'TIME_BUDGET_EXCEEDED');
});

test('a run resumes only from a checkpoint it can name',t=>{
  const r=runtime(t);
  const run=openRun(r);
  commitStep(r,run.id,'s1');
  const checkpoint=r.state(run.id).checkpoint;
  assert.ok(checkpoint);
  assert.throws(()=>r.resume(run.id,'RESUME wrong'),/RESUME_CONFIRMATION_REQUIRED/);
  const resumed=r.resume(run.id,'RESUME '+checkpoint.stateHash);
  assert.equal(resumed.fromSeq,1);
  assert.equal(resumed.steps,1);
});

test('a run can be resumed after the process that opened it is gone',t=>{
  const dir=fixture(t);
  const path=join(dir,'runtime.sqlite');
  const first=openObjectiveRuntime(path,{mode:'offline-review',scope});
  const run=openRun(first);
  commitStep(first,run.id,'s1');
  first.close();
  // A new process opens the same store and finds the run and its checkpoint.
  const second=openObjectiveRuntime(path,{mode:'offline-review',scope});
  t.after(()=>second.close());
  const state=second.state(run.id);
  assert.equal(state.run.stepCount,1);
  assert.equal(state.checkpoint.seq,1);
  const resumed=second.resume(run.id,'RESUME '+state.checkpoint.stateHash);
  assert.equal(resumed.fromSeq,1);
  commitStep(second,run.id,'s2');
  assert.equal(second.state(run.id).run.stepCount,2);
});

test('a run is completed only with a verifier verdict',t=>{
  const r=runtime(t);
  const run=openRun(r);
  assert.throws(()=>r.complete(run.id,{objectiveVerified:true,verificationHash:'not-a-hash'}),/INVALID_VERDICT/);
  const closed=r.complete(run.id,{objectiveVerified:true,verificationHash:'a'.repeat(64)});
  assert.equal(closed.state,'completed');
  assert.equal(closed.verdict.objectiveVerified,true);
  // A completed run cannot be committed to again.
  assert.throws(()=>commitStep(r,run.id,'s2'),/RUN_NOT_OPEN/);
});

test('an abandoned run keeps its history',t=>{
  const r=runtime(t);
  const run=openRun(r);
  commitStep(r,run.id,'s1');
  const abandoned=r.abandon(run.id,'PLANNER_STOPPED');
  assert.equal(abandoned.state,'abandoned');
  assert.equal(r.state(run.id).run.stepCount,1);
  assert.equal(r.state(run.id).steps.length,1);
});

test('the event chain verifies',t=>{
  const r=runtime(t);
  const run=openRun(r);
  commitStep(r,run.id,'s1');
  assert.equal(r.verify().valid,true);
});

test('the runner completes a run when the verifier is satisfied',async t=>{
  const r=runtime(t);
  const run=openRun(r);
  let calls=0;
  const result=await runObjective({
    runtime:r,runId:run.id,
    planner:({stepCount})=>stepCount===0?{kind:'act',id:'s1',plan:{do:'sum'},objective:'add 2, 3 and 5'}:{kind:'stop'},
    loopFactory:()=>({run:async()=>({status:'completed',receipts:[{taskId:'t1',tool:'math.sum',status:'verified',output:{sum:10}}],refusals:[],final:'10',objectiveVerified:false})}),
    verifier:{verify:async({receipts})=>receipts.length?{objectiveVerified:true,verificationHash:'b'.repeat(64)}:{objectiveVerified:false,verificationHash:'b'.repeat(64)}}
  });
  assert.equal(result.state,'completed');
  assert.equal(result.steps.length,1);
  assert.equal(r.state(run.id).run.state,'completed');
});

test('the runner abandons a run when the planner stops',async t=>{
  const r=runtime(t);
  const run=openRun(r);
  const result=await runObjective({
    runtime:r,runId:run.id,
    planner:()=>({kind:'stop'}),
    loopFactory:()=>({run:async()=>({status:'completed',receipts:[],refusals:[]})}),
    verifier:{verify:async()=>({objectiveVerified:false,verificationHash:'c'.repeat(64)})}
  });
  assert.equal(result.state,'abandoned');
  assert.equal(result.stopped,'PLANNER_STOPPED');
  assert.equal(r.state(run.id).run.state,'abandoned');
});

test('the runner stops on the step budget',async t=>{
  const r=runtime(t);
  const run=openRun(r,{bounds:{...bounds,maxSteps:2}});
  const result=await runObjective({
    runtime:r,runId:run.id,
    planner:({stepCount})=>({kind:'act',id:'s'+stepCount,plan:{},objective:'try'}),
    loopFactory:()=>({run:async()=>({status:'completed',receipts:[],refusals:[]})}),
    verifier:{verify:async()=>({objectiveVerified:false,verificationHash:'d'.repeat(64)})}
  });
  assert.equal(result.state,'abandoned');
  assert.equal(result.stopped,'STEP_BUDGET_EXCEEDED');
  assert.equal(result.steps.length,2);
});

test('a failed step is recorded and does not count as progress',async t=>{
  const r=runtime(t);
  const run=openRun(r);
  const result=await runObjective({
    runtime:r,runId:run.id,
    planner:({stepCount})=>({kind:'act',id:'s'+stepCount,plan:{},objective:'try'}),
    loopFactory:()=>({run:async()=>({status:'failed',receipts:[],refusals:[{reason:'TOOL_FAILED'}]})}),
    verifier:{verify:async()=>({objectiveVerified:false,verificationHash:'e'.repeat(64)})}
  });
  assert.equal(result.state,'abandoned');
  const recorded=r.state(run.id).steps;
  assert.equal(recorded.length>0,true);
  assert.equal(recorded[0].result.status,'failed');
});

test('the CLI reads the runtime and refuses an unknown command',t=>{
  const dir=fixture(t);
  const path=join(dir,'runtime.sqlite');
  const r=openObjectiveRuntime(path,{mode:'offline-review',scope:{actor:'local-operator',tenant:'local'}});
  const run=r.openRun({objective:'x',criteria:[{id:'a',statement:'b'}],bounds,plan:{}});
  r.close();
  const run2=(()=>{const x=openObjectiveRuntime(path,{mode:'offline-review',scope:{actor:'local-operator',tenant:'local'}});const s=x.runs();x.close();return s;})();
  assert.equal(run2.length,1);
  assert.equal(run2[0].id,run.id);
  const cliRun=args=>spawnSync(process.execPath,[cli,...args],{env:{...process.env,ETERNYX_OBJECTIVE_RUNTIME_PATH:path},encoding:'utf8'});
  const bad=cliRun(['nonsense']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/INVALID_RUNTIME_COMMAND/);
});
