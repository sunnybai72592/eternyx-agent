import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createWasmWorkforce,inspectWorkforceGraph,verifyWasmWorkforce} from '../src/wasm-workforce.mjs';
const owner={actor:'alice',tenant:'local'},other={actor:'bob',tenant:'local'};
const cfg={mode:'local-rehearsal',scope:owner};
const op=op=>({op}),input=index=>({op:'input',index}),constant=value=>({op:'const',value});
const graph=()=>({objective:'Compute and check',tasks:[
 {id:'total',inputs:[{literal:6},{literal:7}],instructions:[input(0),input(1),op('mul')]},
 {id:'check',inputs:[{from:'total'}],instructions:[input(0),constant(42),op('eq')]},
 {id:'score',inputs:[{from:'total'},{from:'check'}],instructions:[input(0),input(1),op('add'),constant(43),op('eq')]}
]});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
test('specialist assignment, bounded work accounting and preflight are deterministic',()=>{
 const g=graph(),p=inspectWorkforceGraph(g);
 assert.deepEqual(p,inspectWorkforceGraph(g));
 assert.deepEqual(p.allocation.map(x=>x.role),['arithmetic','logic','mixed']);
 assert.deepEqual(p.allocation.map(x=>x.dependencies),[[],['total'],['total','check']]);
 assert.equal(p.totalInstructions,11);assert.deepEqual(p.usage,{arithmetic:3,logic:3,mixed:5});
 assert.equal(p.requiresApproval,true);
});
test('actual Wasm child programs consume verified upstream results under one exact graph approval',()=>{
 const w=createWasmWorkforce(cfg),r=w.prepare(owner,{eventId:'graph',graph:graph()});
 const d=w.execute(owner,approval(r));
 assert.equal(d.state,'completed');assert.deepEqual(d.result.tasks.map(x=>x.receipt.value),[42,1,1]);
 assert.deepEqual(d.result.tasks[1].childManifest.program.inputs,[42]);
 assert.deepEqual(d.result.tasks[2].childManifest.program.inputs,[42,1]);
 assert.deepEqual(d.result.tasks[2].dependencies.map(x=>x.resultHash),d.result.tasks.slice(0,2).map(x=>x.receipt.resultHash));
 assert.equal(verifyWasmWorkforce(r.manifest,d.result,r.reviewHash),true);
 assert.throws(()=>w.execute(owner,approval(r)),/WORKFORCE_INACTIVE/);
});
test('rejects unknown, forward, cyclic and malformed bindings, duplicate IDs and unbounded work',()=>{
 const edits=[
  g=>g.tasks[0].inputs=[{from:'check'}],g=>g.tasks[0].inputs=[{from:'total'}],
  g=>g.tasks[1].inputs=[{from:'unknown'}],g=>g.tasks[1].id='total',
  g=>g.tasks[0].inputs=[{literal:2147483648},{literal:2}],
  g=>g.tasks[0].inputs=[{literal:1,from:'total'}],g=>g.tasks[0].instructions=[op('loop')],
  g=>g.tasks[0].extra=true,g=>g.tasks[0].inputs=Array(9).fill({literal:1})
 ];
 for(const edit of edits){const g=graph();edit(g);assert.throws(()=>inspectWorkforceGraph(g));}
 const instructions=[constant(1),...Array.from({length:31},()=>[constant(1),op('add')]).flat()];
 assert.throws(()=>inspectWorkforceGraph({objective:'Over budget',tasks:Array.from({length:3},(_,i)=>({id:'t'+i,inputs:[],instructions}))}),/WORKFORCE_BUDGET/);
 assert.throws(()=>createWasmWorkforce(),/LOCKED/);
});
test('parent approval, scope, cancellation, event idempotency, expiry and capacity remain fail closed',()=>{
 let clock=0;const w=createWasmWorkforce({...cfg,clock:()=>clock,maxRuns:2});
 const g=graph(),r=w.prepare(owner,{eventId:'same',graph:g});
 assert.deepEqual(w.prepare(owner,{eventId:'same',graph:g}),r);
 g.tasks[0].inputs[0].literal=9;
 assert.throws(()=>w.prepare(owner,{eventId:'same',graph:g}),/EVENT_CONFLICT/);
 assert.throws(()=>w.execute(other,approval(r)),/SCOPE/);
 assert.throws(()=>w.execute(owner,{...approval(r),confirmation:'APPROVE'}),/APPROVAL/);
 assert.equal(w.cancel(owner,r.id).state,'cancelled');
 assert.throws(()=>w.execute(owner,approval(r)),/INACTIVE/);
 const b=w.prepare(owner,{eventId:'expiry',graph:g});clock=300000;
 assert.throws(()=>w.execute(owner,approval(b)),/INACTIVE/);
 assert.throws(()=>w.prepare(owner,{eventId:'full',graph:g}),/CAPACITY/);
});
test('collective verifier rejects reordered, omitted and forged dependency-bound receipts even after rehashing',()=>{
 const w=createWasmWorkforce(cfg),r=w.prepare(owner,{eventId:'verify',graph:graph()}),done=w.execute(owner,approval(r));
 const edits=[
  d=>d.tasks.reverse(),d=>d.tasks.pop(),d=>d.tasks[1].dependencies[0].resultHash='0'.repeat(64),
  d=>d.tasks[2].role='logic',d=>d.tasks[0].receipt.value=0,
  d=>d.tasks[1].childManifest.program.inputs[0]=0
 ];
 for(const edit of edits){
  const d=structuredClone(done.result);edit(d);delete d.resultHash;d.resultHash=hash(d);
  assert.equal(verifyWasmWorkforce(r.manifest,d,r.reviewHash),false);
 }
 const m=structuredClone(r.manifest);m.plan.allocation[0].role='logic';
 assert.equal(verifyWasmWorkforce(m,done.result,hash(m)),false);
});
test('parent deadline suppresses partial collective publication',()=>{
 let calls=0;const w=createWasmWorkforce({...cfg,clock:()=>++calls>12?300000:0});
 const r=w.prepare(owner,{eventId:'deadline',graph:graph()}),d=w.execute(owner,approval(r));
 assert.equal(d.state,'failed');assert.equal(d.result,null);
});
