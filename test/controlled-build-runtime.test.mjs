import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compileWasmProject,createControlledBuildRuntime,verifyControlledBuildPackage,replayControlledBuildPackage} from '../src/controlled-build-runtime.mjs';
const scope={actor:'operator',tenant:'local'};
const request=(eventId='build')=>({eventId,projectId:'calculator',revision:1,modules:[
 {name:'double_plus_one',arity:1,instructions:[{op:'inline',module:'double'},{op:'const',value:1},{op:'add'}],tests:[{id:'positive',inputs:[5],expected:11},{id:'wrap',inputs:[2147483647],expected:-1}]},
 {name:'double',arity:1,instructions:[{op:'input',index:0},{op:'const',value:2},{op:'mul'}],tests:[{id:'negative',inputs:[-6],expected:-12},{id:'zero',inputs:[0],expected:0}]}
]});
const make=(opts={})=>createControlledBuildRuntime({mode:'local-rehearsal',scope,...opts});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const exportReq=r=>({...approve(r),confirmation:'EXPORT '+r.reviewHash});
function complete(q=request()){const a=make(),r=a.prepare(scope,q),done=a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);return {a,r,done};}
test('actual dependency-ordered binary build and functional tests with signed overflow',()=>{
 const {a,r,done}=complete();
 assert.deepEqual(done.result.buildOrder,['double','double_plus_one']);
 assert.deepEqual(done.result.evidence.tests.map(t=>t.actual),[-12,0,11,-1]);
 assert.equal(done.result.evidence.buildGate,'passed');assert.equal(done.result.evidence.imports,0);
 assert.equal(a.verify(scope,r.id,done.result),true);
 const p=a.exportPackage(scope,exportReq(r));
 for(const artifact of p.artifacts){
  const bytes=Buffer.from(artifact.content,'base64');
  assert.equal(createHash('sha256').update(bytes).digest('hex'),artifact.sha256);
  assert.equal(WebAssembly.validate(bytes),true);
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)),[]);
 }
});
test('functional assertion mismatch blocks artifact release',()=>{
 const q=request();q.modules[0].tests[0].expected=10;
 const {a,r,done}=complete(q);assert.equal(done.result.evidence.buildGate,'blocked');
 assert.equal(done.result.evidence.tests.find(t=>t.id==='positive').actual,11);
 assert.throws(()=>a.exportPackage(scope,exportReq(r)),/BUILD_RELEASE_BLOCKED/);
});
test('dependency cycles, missing modules, arity mismatch and hostile instructions fail admission',()=>{
 for(const mutate of [q=>q.modules[1].instructions=[{op:'inline',module:'double_plus_one'}],q=>q.modules[0].instructions[0].module='missing',q=>{q.modules[1].arity=2;q.modules[1].tests.forEach(t=>t.inputs.push(0));},q=>q.modules[0].instructions=[{op:'import',module:'host'}],q=>q.modules[0].name='../escape',q=>q.modules[0].wasm='AGFzbQ==',q=>q.modules[1].tests[0].inputs=[1.5]]){
  const q=request();mutate(q);assert.throws(()=>compileWasmProject(q));
 }
});
test('expanded instruction budget rejects exponential inlining',()=>{
 const q=request();q.modules[1].instructions=[{op:'input',index:0},...Array.from({length:30},()=>[{op:'const',value:1},{op:'add'}]).flat()];
 q.modules[0].instructions=[{op:'inline',module:'double'},{op:'inline',module:'double'},{op:'add'}];
 assert.throws(()=>compileWasmProject(q),/BUILD_EXPANSION_LIMIT/);
});
test('exact scope, approval, expiration and one-use build admission',()=>{
 let t=1;const a=make({clock:()=>t,maxRuns:2}),q=request(),r=a.prepare(scope,q);
 assert.throws(()=>createControlledBuildRuntime(),/BUILD_RUNTIME_LOCKED/);
 assert.throws(()=>a.execute({actor:'other',tenant:'local'},approve(r)),/BUILD_SCOPE_DENIED/);
 assert.throws(()=>a.execute(scope,{...approve(r),confirmation:'yes'}),/BUILD_APPROVAL_REQUIRED/);
 q.modules[0].tests[0].expected=0;assert.throws(()=>a.prepare(scope,q),/BUILD_EVENT_CONFLICT/);
 r.manifest.plan.request.modules[0].tests[0].expected=0;
 const done=a.execute(scope,approve(r));assert.equal(done.result.evidence.buildGate,'passed');
 assert.throws(()=>a.execute(scope,approve(r)),/BUILD_RUN_INACTIVE/);
 const next=a.prepare(scope,request('expired'));t+=300000;
 assert.throws(()=>a.execute(scope,approve(next)),/BUILD_RUN_INACTIVE/);
});
test('portable artifacts are regenerated and a fresh real build reproduces the exact receipt',()=>{
 const {a,r,done}=complete(),p=a.exportPackage(scope,exportReq(r));
 assert.deepEqual(p,a.exportPackage(scope,exportReq(r)));
 assert.equal(verifyControlledBuildPackage(JSON.parse(JSON.stringify(p))).historicalExecutionAuthenticated,false);
 assert.throws(()=>replayControlledBuildPackage(p,'yes'),/BUILD_APPROVAL_REQUIRED/);
 assert.deepEqual(replayControlledBuildPackage(p,'REPLAY '+p.packageHash).receipt,done.result);
 for(const mutate of [v=>v.artifacts[0].content='AGFzbQ==',v=>v.artifacts[0].name='../file',v=>v.receipt.evidence.tests[0].actual=99,v=>v.manifest.plan.buildOrder.reverse()]){
  const bad=structuredClone(p);mutate(bad);const {packageHash,...body}=bad;bad.packageHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');assert.throws(()=>verifyControlledBuildPackage(bad));
 }
});
