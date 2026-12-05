import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createComputeWorkflows,previewComputeWorkflow,verifyComputeWorkflow} from '../src/compute-workflows.mjs';
const owner={actor:'alice',tenant:'local'},other={actor:'bob',tenant:'local'},config={mode:'local-rehearsal',scope:owner};
const op=op=>({op}),input=index=>({op:'input',index});
const template=()=>({schema:'eternyx-compute-template-v1',name:'reconcile',objective:'Compute total and compare',parameters:[
 {name:'quantity',min:0,max:1000},{name:'price',min:0,max:1000},{name:'expected',min:0,max:1000000}],
 tasks:[
 {id:'total',inputs:[{param:'quantity'},{param:'price'}],instructions:[input(0),input(1),op('mul')]},
 {id:'match',inputs:[{from:'total'},{param:'expected'}],instructions:[input(0),input(1),op('eq')]}],
 outputs:[{name:'total',from:'total'},{name:'matches',from:'match'}],
 assertions:[{name:'correct-total',output:'total',equals:{param:'expected'}},{name:'correct-flag',output:'matches',equals:{literal:1}}]});
const args=(expected=42)=>({quantity:6,price:7,expected});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
test('reusable template preview resolves typed parameters and yields stable module fingerprints',()=>{
 const t=template(),a=previewComputeWorkflow(t,args()),b=previewComputeWorkflow(t,args(43));
 assert.deepEqual(a,previewComputeWorkflow(t,args()));
 assert.equal(a.templateHash,b.templateHash);assert.notEqual(a.argumentsHash,b.argumentsHash);
 assert.deepEqual(a.plan.allocation.map(x=>x.moduleHash),b.plan.allocation.map(x=>x.moduleHash));
 assert.deepEqual(a.graph.tasks[0].inputs,[{literal:6},{literal:7}]);
 assert.deepEqual(a.assertions.map(x=>x.expected),[42,1]);
 assert.equal(a.requiresApproval,true);
});
test('actual Wasm workflow produces named outputs, dependency receipts and truthful mismatch reports',()=>{
 const w=createComputeWorkflows(config);
 for(const [i,target] of [42,43].entries()){
  const r=w.prepare(owner,{eventId:'run-'+i,template:template(),arguments:args(target)});
  const done=w.execute(owner,approve(r));
  assert.equal(done.state,'completed');
  assert.deepEqual(done.result.outputs.map(x=>x.value),[42,i===0?1:0]);
  assert.equal(done.result.allMatch,i===0);
  assert.deepEqual(done.result.checks.map(x=>x.matches),[i===0,i===0]);
  assert.equal(done.result.outputs[0].receiptHash,done.result.workforceResult.tasks[0].receipt.resultHash);
  assert.equal(verifyComputeWorkflow(r.manifest,done.result,r.reviewHash),true);
  assert.throws(()=>w.execute(owner,approve(r)),/INACTIVE/);
 }
});
test('template rejects malformed contracts, unbound inputs, unused parameters and invalid output references',()=>{
 const edits=[
  t=>t.parameters[0].min=2000,t=>t.parameters.push({...t.parameters[0]}),
  t=>t.parameters[0].name='constructor',t=>t.tasks[0].inputs[0]={param:'missing'},
  t=>t.tasks[0].inputs[0]={from:'match'},t=>t.tasks[0].inputs[0]={literal:6},
  t=>t.outputs[0].from='missing',t=>t.outputs.push({...t.outputs[0]}),
  t=>t.assertions[0].output='missing',t=>t.assertions[0].equals={literal:2147483648},
  t=>t.assertions.push({...t.assertions[0]}),t=>t.tasks[0].instructions=[op('loop')],
  t=>t.extra=true
 ];
 for(const edit of edits){const t=template();edit(t);assert.throws(()=>previewComputeWorkflow(t,args()));}
 for(const a of [{...args(),extra:1},{quantity:6,price:7},{...args(),price:-1},{...args(),expected:1.5}])assert.throws(()=>previewComputeWorkflow(template(),a));
 assert.throws(()=>createComputeWorkflows(),/LOCKED/);
});
test('review binds template, invocation, scope and single-use authorization; cancellation and capacity remain bounded',()=>{
 let time=0;const w=createComputeWorkflows({...config,clock:()=>time,maxRuns:2});
 const request={eventId:'same',template:template(),arguments:args()};
 const r=w.prepare(owner,request);assert.deepEqual(w.prepare(owner,request),r);
 assert.throws(()=>w.prepare(owner,{...request,arguments:args(43)}),/EVENT_CONFLICT/);
 assert.throws(()=>w.execute(other,approve(r)),/SCOPE/);
 assert.throws(()=>w.execute(owner,{...approve(r),confirmation:'APPROVE'}),/APPROVAL/);
 request.arguments.quantity=100;
 assert.equal(w.execute(owner,approve(r)).result.outputs[0].value,42);
 const next=w.prepare(owner,{...request,eventId:'cancel'});
 assert.equal(w.cancel(owner,next.id).state,'cancelled');
 assert.throws(()=>w.execute(owner,approve(next)),/INACTIVE/);
 assert.throws(()=>w.prepare(owner,{...request,eventId:'full'}),/CAPACITY/);
 const fresh=createComputeWorkflows({...config,clock:()=>time});
 const exp=fresh.prepare(owner,{...request,eventId:'expire'});
 time=300000;assert.throws(()=>fresh.execute(owner,approve(exp)),/INACTIVE/);
});
test('offline report verifier rejects recomputed forged report, parameter change and child evidence substitution',()=>{
 const w=createComputeWorkflows(config),r=w.prepare(owner,{eventId:'verify',template:template(),arguments:args()}),d=w.execute(owner,approve(r));
 for(const edit of [
  x=>x.outputs[0].value=0,x=>x.outputs.reverse(),x=>x.outputs[0].receiptHash='0'.repeat(64),
  x=>x.checks[0].matches=false,x=>x.allMatch=false,x=>x.workforceResult.tasks.pop()
 ]){
  const forged=structuredClone(d.result);edit(forged);delete forged.resultHash;forged.resultHash=hash(forged);
  assert.equal(verifyComputeWorkflow(r.manifest,forged,r.reviewHash),false);
 }
 const m=structuredClone(r.manifest);m.arguments.quantity=9;
 assert.equal(verifyComputeWorkflow(m,d.result,hash(m)),false);
 assert.equal(verifyComputeWorkflow(r.manifest,d.result,'0'.repeat(64)),false);
});
