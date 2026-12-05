import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createIsolatedCompute,inspectWasmProgram,verifyIsolatedReceipt} from '../src/isolated-wasm-compute.mjs';
const owner={actor:'alice',tenant:'local'},other={actor:'bob',tenant:'local'};
const p=(inputs,instructions)=>({inputs,instructions});
const c=value=>({op:'const',value}),i=index=>({op:'input',index}),op=op=>({op});
const config={mode:'local-rehearsal',scope:owner};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('bounded Wasm executes programmable arithmetic, bitwise and conditional instructions',()=>{
 const vm=createIsolatedCompute(config);
 const cases=[
  [p([6,7],[i(0),i(1),op('mul'),c(2),op('add')]),44],
  [p([], [c(2147483647),c(1),op('add')]),-2147483648],
  [p([], [c(-2147483648),c(1),op('sub')]),2147483647],
  [p([], [c(-1),c(3),op('and'),c(8),op('or'),c(2),op('xor')]),9],
  [p([], [c(-2),c(1),op('lt')]),1],
  [p([], [c(4),c(4),op('eq')]),1],
  [p([], [c(10),c(20),c(0),op('select')]),20],
  [p([], [c(10),c(20),c(-1),op('select')]),10],
  [p([], [c(-2147483648),c(-1),op('mul')]),-2147483648]
 ];
 for(const [n,[program,expected]] of cases.entries()){
  const meta=inspectWasmProgram(program);
  assert.equal(meta.limits.imports,0);assert.equal(meta.limits.memoryPages,0);
  const r=vm.prepare(owner,{eventId:'event-'+n,program});
  assert.equal(r.manifest.moduleHash,meta.moduleHash);
  const done=vm.execute(owner,approve(r));assert.equal(done.state,'completed');assert.equal(done.result.value,expected);
  assert.equal(verifyIsolatedReceipt(r.manifest,done.result,r.reviewHash),true);
  assert.throws(()=>vm.execute(owner,approve(r)),/RUN_INACTIVE/);
 }
});
test('rejects arbitrary code, module bytes, loops, invalid stack and oversized programs',()=>{
 for(const program of [
  {inputs:[],instructions:[c(1)],wasm:'AGFzbQ=='},
  p([], [op('loop')]),p([], [op('call')]),p([], [op('memory.grow')]),
  p([], [op('add')]),p([], [c(1),c(2)]),p([], [i(0)]),
  p([], [c(2147483648)]),p([], [c(1.5)]),p([], [c(NaN)]),
  p([],Array(17).fill(c(1))),p([],Array(65).fill(c(1))),
  p(Array(9).fill(1),[i(0)]),p([,],[i(0)]),
  p([], [{op:'const',value:1,extra:true}]),p([], [op('constructor')])
 ])assert.throws(()=>inspectWasmProgram(program));
 assert.throws(()=>createIsolatedCompute(),/LOCKED/);
});
test('review scope, exact approval, immutable event binding, expiry and cancellation fail closed',()=>{
 let now=1000;const vm=createIsolatedCompute({...config,clock:()=>now,maxRuns:3});
 const program=p([3],[i(0),c(2),op('mul')]);
 const r=vm.prepare(owner,{eventId:'same',program});
 assert.deepEqual(vm.prepare(owner,{eventId:'same',program}),r);
 assert.throws(()=>vm.prepare(owner,{eventId:'same',program:p([], [c(9)])}),/EVENT_CONFLICT/);
 assert.throws(()=>vm.inspect(other,r.id),/SCOPE_DENIED/);
 assert.throws(()=>vm.execute(other,approve(r)),/SCOPE_DENIED/);
 assert.throws(()=>vm.execute(owner,{...approve(r),confirmation:'APPROVE'}),/EXACT_APPROVAL_REQUIRED/);
 program.inputs[0]=100;r.manifest.program.inputs[0]=200;
 assert.equal(vm.execute(owner,approve(r)).result.value,6);
 const cancel=vm.prepare(owner,{eventId:'cancel',program});
 assert.equal(vm.cancel(owner,cancel.id).state,'cancelled');
 assert.throws(()=>vm.execute(owner,approve(cancel)),/RUN_INACTIVE/);
 const expire=vm.prepare(owner,{eventId:'expire',program});
 now+=300000;
 assert.throws(()=>vm.execute(owner,approve(expire)),/RUN_INACTIVE/);
 assert.equal(vm.inspect(owner,expire.id).state,'expired');
 assert.throws(()=>vm.prepare(owner,{eventId:'overflow',program}),/CAPACITY/);
});
test('independent verifier rejects recomputed forged outputs, changed program and module identity',()=>{
 const vm=createIsolatedCompute(config),r=vm.prepare(owner,{eventId:'verify',program:p([], [c(2),c(3),op('add')])});
 const done=vm.execute(owner,approve(r)),forged={...done.result,value:999};
 delete forged.resultHash;forged.resultHash=createHash('sha256').update(JSON.stringify(forged)).digest('hex');
 assert.equal(verifyIsolatedReceipt(r.manifest,forged,r.reviewHash),false);
 assert.equal(verifyIsolatedReceipt({...r.manifest,moduleHash:'0'.repeat(64)},done.result,r.reviewHash),false);
 assert.equal(verifyIsolatedReceipt(r.manifest,done.result,'f'.repeat(64)),false);
 assert.equal(verifyIsolatedReceipt(null,done.result,r.reviewHash),false);
});
test('expiry at publication and backward clocks never publish a successful result',()=>{
 let n=0;const vm=createIsolatedCompute({...config,clock:()=>n});
 const r=vm.prepare(owner,{eventId:'back',program:p([], [c(1)])});
 n=-1;assert.throws(()=>vm.execute(owner,approve(r)),/INVALID_CLOCK/);
 let calls=0;
 const v=createIsolatedCompute({...config,clock:()=>++calls>=4?300000:0});
 const j=v.prepare(owner,{eventId:'late',program:p([], [c(3)])});
 const done=v.execute(owner,approve(j));
 assert.equal(done.state,'failed');assert.equal(done.result,null);assert.equal(done.error,'EXECUTION_EXPIRED');
});
