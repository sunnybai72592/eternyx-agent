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

const revision=(p,feedback='Use separate literal tasks and combine their results',eventId='two')=>({eventId,previousEventId:p.manifest.eventId,proposalHash:p.proposalHash,feedback,confirmation:'REVISE '+p.proposalHash});
test('topology is derived from validated dependencies even when input order is reversed',async t=>{
 const f=fixture(t,async()=>JSON.stringify({status:'planned',tasks:tasks().reverse()}));
 const p=await f.planner.propose(req()),a=p.manifest.analysis;
 assert.equal(a.taskCount,3);assert.equal(a.dependencyCount,2);assert.equal(a.depth,2);
 assert.deepEqual(a.waves,[['b','a'],['c']]);assert.deepEqual(a.outputs,['c']);assert.deepEqual(a.tasks[0].dependsOn,['a','b']);
 a.waves[0].push('fake');assert.deepEqual(f.planner.inspect('one').manifest.analysis.waves,[['b','a'],['c']]);
 assert.equal(existsSync(f.path),false);
});
test('revision requires exact consent and binds the same objective and prior plan to replacement',async t=>{
 const seen=[];const f=fixture(t,async input=>{seen.push(input);return proposal();});
 const p=await f.planner.propose(req());
 await assert.rejects(f.planner.revise({...revision(p),confirmation:'yes'}),/REVISION_APPROVAL/);
 assert.equal(f.router.status().calls,1);assert.equal(f.planner.inspect('one').state,'awaiting_retention');
 const q=await f.planner.revise(revision(p));
 assert.equal(seen[1].objective,p.manifest.objective);assert.deepEqual(JSON.parse(seen[1].context),{previousPlan:p.manifest.plan,feedback:revision(p).feedback});
 assert.equal(q.manifest.revision.previousProposalHash,p.proposalHash);assert.equal(q.manifest.revision.previousEventId,'one');
 assert.notEqual(q.proposalHash,p.proposalHash);assert.equal(f.planner.inspect('one').state,'superseded');
 assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);
 assert.equal(existsSync(f.path),false);assert.equal(q.executed,false);
});
test('revised valid graph is retained only under its new event and executes only after separate approval',async t=>{
 let count=0;const f=fixture(t,async()=>{
  if(++count===1)return proposal();
  return JSON.stringify({status:'planned',tasks:[...tasks().slice(0,2),{id:'c',kind:'derived',tool:'math.summary',refs:[{taskId:'a',field:'sum'},{taskId:'b',field:'words'}]}]});
 });
 const p=await f.planner.propose(req()),q=await f.planner.revise(revision(p,'Report count, sum, minimum and maximum of the two intermediate results'));
 assert.equal(q.manifest.analysis.tasks.at(-1).tool,'math.summary');
 assert.throws(()=>f.planner.retain({...retention(q),proposalHash:p.proposalHash,confirmation:'RETAIN '+p.proposalHash},f.store),/RETENTION/);
 const retained=f.planner.retain(retention(q),f.store);assert.equal(retained.state,'retained');
 const store=f.store();try{
  const pending=store.inspect('two');assert.equal(pending.state,'awaiting_review');assert.equal(pending.result,null);
  const done=await store.execute({eventId:'two',reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});
  assert.equal(done.state,'completed');assert.deepEqual(done.result.dataflowResult.tasks.at(-1).receipt.output,{count:2,sum:32,min:2,max:30});
 }finally{store.close();}
});
for(const mode of ['invalid','unsupported','failure']){
 test('revision '+mode+' never restores withdrawn proposal authority',async t=>{
  let count=0;const f=fixture(t,async()=>{
   if(++count===1)return proposal();
   if(mode==='failure')throw Error('offline');
   if(mode==='unsupported')return JSON.stringify({status:'unsupported',reason:'Cannot satisfy feedback'});
   return JSON.stringify({status:'planned',tasks:[{id:'a',kind:'derived',tool:'math.sum',refs:[{taskId:'a',field:'sum'}]}]});
  });
  const p=await f.planner.propose(req());
  if(mode==='unsupported')assert.equal((await f.planner.revise(revision(p))).state,'unsupported');
  else await assert.rejects(f.planner.revise(revision(p)));
  assert.equal(f.planner.inspect('one').state,'superseded');assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);
  await assert.rejects(f.planner.revise(revision(p)),/EVENT_REPLAY/);
  assert.equal(f.router.status().calls,2);assert.equal(existsSync(f.path),false);
 });
}
test('expired and already retained proposals cannot be revised',async t=>{
 let now=1000;const f=fixture(t,async()=>proposal(),{clock:()=>now});
 const a=await f.planner.propose(req());now+=300000;await assert.rejects(f.planner.revise(revision(a)),/INACTIVE/);
 const b=await f.planner.propose(req('three'));f.planner.retain(retention(b),f.store);
 await assert.rejects(f.planner.revise(revision(b)),/INACTIVE/);assert.equal(f.router.status().calls,2);
});
test('revision shares model call budget and cannot replay existing event',async t=>{
 const f=fixture(t,async()=>proposal(),{maxAttempts:2});
 const p=await f.planner.propose(req());await assert.rejects(f.planner.revise(revision(p,'feedback','one')),/EVENT_REPLAY/);
 const q=await f.planner.revise(revision(p));await assert.rejects(f.planner.revise(revision(q,'feedback','three')),/CAPACITY/);
 assert.equal(f.planner.inspect('two').state,'awaiting_retention');assert.equal(f.router.status().calls,2);
});
test('oversized revision context is refused before withdrawing or contacting the model',async t=>{
 const huge=Array.from({length:900},()=>123456);
 const f=fixture(t,async()=>JSON.stringify({status:'planned',tasks:[{id:'a',kind:'literal',tool:'math.sum',input:{values:huge}}]}));
 const p=await f.planner.propose(req());
 await assert.rejects(f.planner.revise(revision(p)),/CONTEXT_LIMIT/);
 assert.equal(f.planner.inspect('one').state,'awaiting_retention');assert.equal(f.router.status().calls,1);
});
test('revision CLI is opt-in and rejects noninteractive sessions before any persistence',t=>{
 const f=fixture(t),file=join(f.dir,'objective.txt');writeFileSync(file,req().objective);
 const cli=fileURLToPath(new URL('../src/model-dataflow-cli.mjs',import.meta.url));
 const r=spawnSync(process.execPath,[cli,'--local-model-revise','fixture:local',f.path,'one',file],{encoding:'utf8',input:'SEND_OBJECTIVE_TO_LOCAL_MODEL\n',timeout:10000});
 assert.equal(r.status,1);assert.match(r.stderr,/INTERACTIVE_APPROVAL_REQUIRED/);assert.equal(existsSync(f.path),false);
});

const alternativeRequest=(p,eventId='alt')=>({eventId,previousEventId:p.manifest.eventId,proposalHash:p.proposalHash,confirmation:'ALTERNATIVE '+p.proposalHash});
const selection=(c,id)=>({originalEventId:c.original.eventId,alternativeEventId:c.alternative.eventId,selectedEventId:id,comparisonHash:c.comparisonHash,confirmation:'SELECT '+id+' '+c.comparisonHash});
const simpler=()=>JSON.stringify({status:'planned',tasks:[{id:'x',kind:'literal',tool:'math.sum',input:{values:[10,20]}}]});
test('alternative requires explicit consent and sends prior graph only to same planning route',async t=>{
 const seen=[];const f=fixture(t,async input=>{seen.push(input);return proposal();});
 const p=await f.planner.propose(req());
 await assert.rejects(f.planner.proposeAlternative({...alternativeRequest(p),confirmation:'yes'}),/ALTERNATIVE_APPROVAL/);
 assert.equal(seen.length,1);
 const a=await f.planner.proposeAlternative(alternativeRequest(p));
 assert.equal(a.state,'awaiting_comparison');assert.equal(f.planner.inspect('one').state,'awaiting_comparison');
 assert.equal(seen[1].objective,p.manifest.objective);assert.deepEqual(JSON.parse(seen[1].context),{previousPlan:p.manifest.plan});
 assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);assert.throws(()=>f.planner.retain(retention(a),f.store),/INACTIVE/);
 assert.equal(existsSync(f.path),false);
});
test('structural dominance cannot establish correctness or execution authority',async t=>{
 let i=0;const f=fixture(t,async()=>++i===1?proposal():simpler());
 const p=await f.planner.propose(req());await f.planner.proposeAlternative(alternativeRequest(p));
 const c=f.planner.compare('one','alt');assert.equal(c.structuralPreference,'alt');assert.equal(c.relationship,'structural-dominance');
 assert.equal(c.original.estimatedBatches,2);assert.equal(c.alternative.estimatedBatches,1);
 assert.equal(c.original.referenceCount,2);assert.equal(c.semanticEquivalenceVerified,false);assert.equal(c.executionAuthorized,false);
 assert.equal(existsSync(f.path),false);assert.deepEqual(f.planner.compare('one','alt'),c);
});
test('identical graphs tie without automatic selection',async t=>{
 const f=fixture(t),p=await f.planner.propose(req());await f.planner.proposeAlternative(alternativeRequest(p));
 const c=f.planner.compare('one','alt');assert.equal(c.relationship,'tie');assert.equal(c.structuralPreference,null);
 assert.equal(f.planner.inspect('one').state,'awaiting_comparison');
});
test('trade-offs have no structural winner',async t=>{
 let i=0;const f=fixture(t,async()=>++i===1?proposal():JSON.stringify({status:'planned',tasks:[{id:'x',kind:'literal',tool:'math.sum',input:{values:Array.from({length:100},()=>100)}}]}));
 const p=await f.planner.propose(req());await f.planner.proposeAlternative(alternativeRequest(p));
 const c=f.planner.compare('one','alt');assert.equal(c.relationship,'trade-off');assert.equal(c.structuralPreference,null);
});
test('select exact pair, preserve earliest expiry, invalidate loser and require fresh retention and execution review',async t=>{
 let i=0,now=1000;const f=fixture(t,async()=>++i===1?proposal():simpler(),{clock:()=>now});
 const p=await f.planner.propose(req());now+=1000;
 const a=await f.planner.proposeAlternative(alternativeRequest(p)),c=f.planner.compare('one','alt');
 assert.throws(()=>f.planner.select({...selection(c,'one'),confirmation:'yes'}),/SELECTION_APPROVAL/);
 assert.throws(()=>f.planner.select(selection(c,'unknown')),/SELECTION_APPROVAL/);
 // Operator can choose the more complete original despite lower structural score.
 const selected=f.planner.select(selection(c,'one'));
 assert.equal(selected.manifest.expiresAt,p.manifest.expiresAt);
 assert.notEqual(selected.proposalHash,p.proposalHash);assert.equal(selected.manifest.selection.comparisonHash,c.comparisonHash);
 assert.equal(f.planner.inspect('alt').state,'not_selected');
 assert.throws(()=>f.planner.select(selection(c,'one')),/COMPARISON_INACTIVE/);
 assert.throws(()=>f.planner.retain(retention(a),f.store),/INACTIVE/);
 assert.throws(()=>f.planner.retain(retention(p),f.store),/RETENTION/);
 f.planner.retain(retention(selected),f.store);
 const store=f.store();try{
  const pending=store.inspect('one');assert.equal(pending.state,'awaiting_review');assert.equal(pending.result,null);
  const done=await store.execute({eventId:'one',reviewHash:pending.reviewHash,confirmation:'APPROVE '+pending.reviewHash});
  assert.equal(done.state,'completed');assert.equal(done.result.dataflowResult.tasks.at(-1).receipt.output.sum,32);
 }finally{store.close();}
});
test('expired original prevents selection even when alternative is still fresh',async t=>{
 let now=1000;const f=fixture(t,async()=>proposal(),{clock:()=>now});const p=await f.planner.propose(req());now+=1000;
 await f.planner.proposeAlternative(alternativeRequest(p));const c=f.planner.compare('one','alt');now=p.manifest.expiresAt;
 assert.throws(()=>f.planner.select(selection(c,'alt')),/COMPARISON_INACTIVE/);assert.equal(existsSync(f.path),false);
});
for(const mode of ['invalid','unsupported','failure']){
 test('alternative '+mode+' cannot create retention authority',async t=>{
  let i=0;const f=fixture(t,async()=>{if(++i===1)return proposal();if(mode==='failure')throw Error('offline');return mode==='unsupported'?JSON.stringify({status:'unsupported',reason:'No alternative'}):'{}';});
  const p=await f.planner.propose(req());
  if(mode==='unsupported')assert.equal((await f.planner.proposeAlternative(alternativeRequest(p))).state,'unsupported');
  else await assert.rejects(f.planner.proposeAlternative(alternativeRequest(p)));
  assert.equal(f.planner.inspect('one').state,'cancelled');assert.throws(()=>f.planner.retain(retention(p),f.store),/INACTIVE/);assert.equal(existsSync(f.path),false);
 });
}
test('comparison CLI rejects noninteractive sessions before persistence',t=>{
 const f=fixture(t),file=join(f.dir,'objective.txt');writeFileSync(file,req().objective);
 const cli=fileURLToPath(new URL('../src/model-dataflow-cli.mjs',import.meta.url));
 const r=spawnSync(process.execPath,[cli,'--local-model-compare','fixture:local',f.path,'one',file],{encoding:'utf8',input:'SEND_OBJECTIVE_TO_LOCAL_MODEL\n',timeout:10000});
 assert.equal(r.status,1);assert.match(r.stderr,/INTERACTIVE_APPROVAL_REQUIRED/);assert.equal(existsSync(f.path),false);
});
