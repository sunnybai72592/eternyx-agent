import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createModelRouter} from '../src/model-router.mjs';
import {createModelDataflowPlanner} from '../src/model-dataflow-planner.mjs';
import {openDurableDataflow} from '../src/durable-dataflow.mjs';
import {durableOperatorScope} from '../src/durable-dataflow-operator.mjs';

const tasks=()=>[
 {id:'a',kind:'literal',tool:'math.sum',input:{values:[10,20]}},
 {id:'b',kind:'literal',tool:'text.stats',input:{text:'alpha beta'}},
 {id:'c',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'},{taskId:'b',field:'words'}]}
];
const proposal=()=>JSON.stringify({status:'planned',tasks:tasks()});
const req=(eventId='one')=>({eventId,objective:'Sum 10 and 20 and add the word count of alpha beta',consent:'SEND_OBJECTIVE_TO_LOCAL_MODEL'});
const retention=p=>({eventId:p.manifest.eventId,proposalHash:p.proposalHash,confirmation:'RETAIN '+p.proposalHash});
function fixture(t,generate=async()=>proposal(),options={}){
 const dir=mkdtempSync(join(tmpdir(),'model-dataflow-')),path=join(dir,'runs.sqlite');
 const router=createModelRouter({mode:'local-rehearsal',providers:[{id:'fixture',adapter:{generate},maxActive:1}],routes:{planning:'fixture'},maxCalls:16});
 const planner=createModelDataflowPlanner({mode:'local-rehearsal',router,providerLabel:'fixture',...options});
 const store=()=>openDurableDataflow(path,{mode:'local-rehearsal',scope:durableOperatorScope});
 t.after(()=>{planner.close();router.close();rmSync(dir,{recursive:true,force:true});});
 return {planner,router,store,path,dir};
}
test('consent is mandatory, preview is non-writing, exact retention creates separate pending review',async t=>{
 const f=fixture(t,async input=>{assert.equal(input.objective,req().objective);assert.deepEqual(Object.keys(input),['system','objective']);return proposal();});
 await assert.rejects(f.planner.propose({...req(),consent:'yes'}),/CONSENT_OR_INPUT/);
 assert.equal(f.router.status().calls,0);
 const p=await f.planner.propose(req());assert.equal(p.state,'awaiting_retention');assert.equal(p.executed,false);assert.equal(existsSync(f.path),false);
 assert.throws(()=>f.planner.retain({...retention(p),confirmation:'RETAIN'},f.store),/RETENTION/);assert.equal(existsSync(f.path),false);
 const r=f.planner.retain(retention(p),f.store);assert.equal(r.state,'retained');assert.equal(r.executed,false);
 const store=f.store();try{
  const pending=store.inspect('one');assert.equal(pending.state,'awaiting_review');assert.equal(pending.result,null);
  assert.notEqual(pending.reviewHash,p.proposalHash);
  await assert.rejects(store.execute({eventId:'one',reviewHash:p.proposalHash,confirmation:'APPROVE '+p.proposalHash}),/APPROVAL/);
  const done=await store.execute({eventId:'one',reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});
  assert.equal(done.state,'completed');assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,32);
 }finally{store.close();}
 assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);
});
test('unsupported response does not retain or fabricate a plan',async t=>{
 const f=fixture(t,async()=>JSON.stringify({status:'unsupported',reason:'Needs an external account'}));
 const p=await f.planner.propose(req());assert.deepEqual(p,{eventId:'one',state:'unsupported',reason:'Needs an external account',executed:false,retained:false});
 assert.equal(existsSync(f.path),false);await assert.rejects(f.planner.propose(req()),/EVENT_REPLAY/);
});
test('invalid model JSON, permission fields, forbidden tools, cycles and missing references deny before retention',async t=>{
 let raw='not JSON';const f=fixture(t,async()=>raw,{maxAttempts:8});
 const bad=[raw,JSON.stringify({status:'planned',tasks:tasks(),approve:true}),
 JSON.stringify({status:'planned',tasks:[{id:'a',kind:'literal',tool:'shell.exec',input:{command:'no'}}]}),
 JSON.stringify({status:'planned',tasks:[{id:'a',kind:'derived',tool:'math.sum',refs:[{taskId:'b',field:'sum'}]},{id:'b',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'}]}]}),
 JSON.stringify({status:'planned',tasks:[{id:'a',kind:'derived',tool:'math.sum',refs:[{taskId:'missing',field:'sum'}]}]})];
 for(let i=0;i<bad.length;i++){raw=bad[i];await assert.rejects(f.planner.propose(req('bad'+i)));}
 assert.equal(existsSync(f.path),false);
});
test('preview is detached, cancellation and expiry cannot create a journal',async t=>{
 let time=1000;const f=fixture(t,async()=>proposal(),{clock:()=>time});
 const p=await f.planner.propose(req());p.manifest.plan.tasks[0].input.values=[999];
 assert.deepEqual(f.planner.inspect('one').manifest.plan.tasks[0].input.values,[10,20]);
 f.planner.cancel('one');assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);
 const q=await f.planner.propose(req('two'));time+=300000;
 assert.equal(f.planner.inspect('two').state,'expired');assert.throws(()=>f.planner.retain(retention(q),f.store),/INACTIVE/);
 time--;assert.throws(()=>f.planner.status(),/CLOCK/);assert.equal(existsSync(f.path),false);
});
test('single flight, failed call budget, event replay and disabled default',async t=>{
 let release;const f=fixture(t,()=>new Promise(resolve=>{release=resolve;}),{maxAttempts:1});
 assert.throws(()=>createModelDataflowPlanner(),/LOCKED/);
 const p=f.planner.propose(req());await assert.rejects(f.planner.propose(req('two')),/BUSY/);
 release('invalid');await assert.rejects(p);assert.equal(f.planner.status().remaining,0);
 await assert.rejects(f.planner.propose(req()),/EVENT_REPLAY/);await assert.rejects(f.planner.propose(req('two')),/CAPACITY/);
});
test('retention conflict does not replace an existing event and is not automatically retried',async t=>{
 const f=fixture(t);const store=f.store();try{store.prepare({eventId:'one',plan:{objective:'Existing',tasks:tasks()}});}finally{store.close();}
 const p=await f.planner.propose(req());assert.throws(()=>f.planner.retain(retention(p),f.store),/EVENT_CONFLICT/);
 assert.equal(f.planner.inspect('one').state,'retention_failed');assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);
 const reopened=f.store();try{assert.equal(reopened.inspect('one').manifest.dataflow.plan.objective,'Existing');}finally{reopened.close();}
});
test('CLI refuses noninteractive model consent before creating a database or contacting model',t=>{
 const f=fixture(t),file=join(f.dir,'objective.txt');writeFileSync(file,req().objective);
 const cli=fileURLToPath(new URL('../src/model-dataflow-cli.mjs',import.meta.url));
 const r=spawnSync(process.execPath,[cli,'--local-model-review','fixture:local',f.path,'one',file],{encoding:'utf8',input:'SEND_OBJECTIVE_TO_LOCAL_MODEL\n',timeout:10000});
 assert.equal(r.status,1);assert.match(r.stderr,/INTERACTIVE_APPROVAL_REQUIRED/);assert.equal(existsSync(f.path),false);
});
