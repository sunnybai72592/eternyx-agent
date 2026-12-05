import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {buildIsolatedWasmArtifact,evaluateIsolatedWasmReference} from './isolated-wasm-compute.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const moduleName=v=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,31}$/.test(v)&&!['constructor','prototype','__proto__'].includes(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const i32=v=>int(v,-2147483648,2147483647)&&!Object.is(v,-0);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const digest=v=>createHash('sha256').update(v).digest('hex');
const copy=v=>structuredClone(v);
const worker=fileURLToPath(new URL('./wasm-project-build-worker.mjs',import.meta.url));
const invalid=()=>deny('INVALID_BUILD_PROJECT');
const MAX_SOURCE=32768,MAX_PACKAGE=262144;
function bounded(v,limit){let s;try{s=JSON.stringify(v);}catch{invalid();}if(typeof s!=='string'||Buffer.byteLength(s)>limit)deny('BUILD_SIZE_LIMIT');return s;}
export function compileWasmProject(request){
 const encoded=bounded(request,MAX_SOURCE);
 if(!same(JSON.parse(encoded),request)||!exact(request,['eventId','projectId','revision','modules'])||!id(request.eventId)||!id(request.projectId)||!int(request.revision,1,999999)||!Array.isArray(request.modules)||!int(request.modules.length,1,4))invalid();
 const modules=new Map(),ordered=[],visiting=new Set(),built=new Map(),caseIds=new Set();
 for(const m of request.modules){
  if(!exact(m,['name','arity','instructions','tests'])||!moduleName(m.name)||modules.has(m.name)||!int(m.arity,0,8)||!Array.isArray(m.instructions)||!int(m.instructions.length,1,64)||!Array.isArray(m.tests)||!int(m.tests.length,1,6))invalid();
  for(const t of m.tests){
   if(!exact(t,['id','inputs','expected'])||!id(t.id)||caseIds.has(t.id)||!Array.isArray(t.inputs)||t.inputs.length!==m.arity||!t.inputs.every(i32)||!i32(t.expected))invalid();
   caseIds.add(t.id);
  }
  modules.set(m.name,m);
 }
 if(caseIds.size>16)deny('BUILD_TEST_LIMIT');
 function visit(name){
  if(built.has(name))return built.get(name);
  if(visiting.has(name))deny('BUILD_DEPENDENCY_CYCLE');
  const m=modules.get(name);if(!m)deny('BUILD_DEPENDENCY_MISSING');
  visiting.add(name);const instructions=[],dependencies=[];
  for(const ins of m.instructions){
   if(exact(ins,['op','module'])&&ins.op==='inline'){
    if(!moduleName(ins.module)||!modules.has(ins.module))deny('BUILD_DEPENDENCY_MISSING');
    if(modules.get(ins.module).arity!==m.arity)deny('BUILD_DEPENDENCY_ARITY');
    const dep=visit(ins.module);
    // Every inlined module is already a complete validated expression.
    if(!dependencies.includes(ins.module))dependencies.push(ins.module);
    instructions.push(...dep.instructions);
   }else instructions.push(ins);
   if(instructions.length>64)deny('BUILD_EXPANSION_LIMIT');
  }
  const program={inputs:Array(m.arity).fill(0),instructions};
  const {metadata,bytes}=buildIsolatedWasmArtifact(program);
  const artifact={name:m.name+'.wasm',encoding:'base64',bytes:bytes.length,sha256:digest(bytes),content:Buffer.from(bytes).toString('base64')};
  const result={name,arity:m.arity,dependencies,instructions,metrics:metadata,artifact,tests:m.tests.map(t=>({id:t.id,inputs:[...t.inputs],expected:t.expected}))};
  built.set(name,result);ordered.push(result);visiting.delete(name);return result;
 }
 for(const m of request.modules)visit(m.name);
 return {request:copy(request),buildOrder:ordered.map(m=>m.name),modules:ordered,limits:{sourceBytes:MAX_SOURCE,modules:4,expandedInstructionsPerModule:64,tests:16,inputs:8,imports:0,memoryPages:0,externalDependencies:0}};
}
function expectedEvidence(plan){
 const artifacts=plan.modules.map(m=>({name:m.artifact.name,bytes:m.artifact.bytes,sha256:m.artifact.sha256}));
 const tests=plan.modules.flatMap(m=>m.tests.map(t=>{
  const actual=evaluateIsolatedWasmReference({inputs:t.inputs,instructions:m.instructions});
  return {module:m.name,id:t.id,expected:t.expected,actual,passed:actual===t.expected};
 }));
 return {artifacts,tests,buildGate:tests.every(t=>t.passed)?'passed':'blocked',imports:0,memoryPages:0,externalActions:false};
}
function runBuild(plan){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-wasm-build-'));
 try{
  const r=spawnSync(process.execPath,['--max-old-space-size=32','--max-semi-space-size=4',worker],{cwd:dir,env:{},shell:false,input:JSON.stringify(plan.request),encoding:'utf8',timeout:8000,maxBuffer:65536,windowsHide:true,killSignal:'SIGKILL'});
  if(r.error||r.signal||r.status!==0)deny('BUILD_WORKER_FAILED');
  let result;try{result=JSON.parse(r.stdout);}catch{deny('BUILD_WORKER_INVALID');}
  if(!same(result,expectedEvidence(plan)))deny('BUILD_EVIDENCE_MISMATCH');
  return result;
 }finally{rmSync(dir,{recursive:true,force:true});}
}
function receiptFor(plan,reviewHash,evidence){
 const body={schema:'eternyx-wasm-project-build-receipt-v1',reviewHash,projectId:plan.request.projectId,revision:plan.request.revision,buildOrder:plan.buildOrder,evidence,arbitrarySourceExecuted:false,repositoryWritten:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function createControlledBuildRuntime({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('BUILD_RUNTIME_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||!int(maxRuns,1,16)||typeof clock!=='function')invalid();
 const owner=copy(scope),runs=new Map(),events=new Map();let last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('BUILD_CLOCK_INVALID');last=n;return n;};
 const guard=ctx=>{if(!same(ctx,owner))deny('BUILD_SCOPE_DENIED');};
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('BUILD_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;};
 function prepare(ctx,request){
  guard(ctx);const plan=compileWasmProject(request),manifest={schema:'eternyx-wasm-project-build-review-v1',scope:copy(owner),plan},reviewHash=hash(manifest);
  if(events.has(request.eventId)){const r=get(ctx,events.get(request.eventId));if(r.reviewHash!==reviewHash)deny('BUILD_EVENT_CONFLICT');return copy(r);}
  if(runs.size>=maxRuns)deny('BUILD_CAPACITY');
  const r={id:randomUUID(),manifest,reviewHash,expiresAt:now()+300000,state:'awaiting_review',result:null,error:null};
  runs.set(r.id,r);events.set(request.eventId,r.id);return copy(r);
 }
 function execute(ctx,a){
  if(!exact(a,['id','reviewHash','confirmation']))deny('BUILD_APPROVAL_REQUIRED');
  const r=get(ctx,a.id);if(r.state!=='awaiting_review')deny('BUILD_RUN_INACTIVE');
  if(a.reviewHash!==r.reviewHash||a.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)deny('BUILD_APPROVAL_REQUIRED');
  r.state='running';
  try{r.result=receiptFor(r.manifest.plan,r.reviewHash,runBuild(r.manifest.plan));r.state='completed';}
  catch(e){r.state='failed';r.error=['BUILD_WORKER_FAILED','BUILD_WORKER_INVALID','BUILD_EVIDENCE_MISMATCH'].includes(e.message)?e.message:'BUILD_FAILED';}
  return copy(r);
 }
 function cancel(ctx,id){const r=get(ctx,id);if(r.state!=='awaiting_review')deny('BUILD_RUN_INACTIVE');r.state='cancelled';return copy(r);}
 function verify(ctx,id,receipt){const r=get(ctx,id);return r.state==='completed'&&same(r.result,receipt)&&same(receipt,receiptFor(r.manifest.plan,r.reviewHash,expectedEvidence(r.manifest.plan)));}
 function exportPackage(ctx,a){
  if(!exact(a,['id','reviewHash','confirmation']))deny('BUILD_APPROVAL_REQUIRED');
  const r=get(ctx,a.id);if(r.state!=='completed'||!verify(ctx,r.id,r.result)||r.result.evidence.buildGate!=='passed')deny('BUILD_RELEASE_BLOCKED');
  if(a.reviewHash!==r.reviewHash||a.confirmation!=='EXPORT '+r.reviewHash)deny('BUILD_APPROVAL_REQUIRED');
  const body={schema:'eternyx-wasm-project-build-package-v1',manifest:r.manifest,reviewHash:r.reviewHash,receipt:r.result,artifacts:r.manifest.plan.modules.map(m=>m.artifact)};
  const pkg=copy({...body,packageHash:hash(body)});verifyControlledBuildPackage(pkg);return pkg;
 }
 return Object.freeze({prepare,execute,cancel,verify,exportPackage,inspect:(ctx,id)=>copy(get(ctx,id))});
}
export function verifyControlledBuildPackage(pkg){
 bounded(pkg,MAX_PACKAGE);
 if(!exact(pkg,['schema','manifest','reviewHash','receipt','artifacts','packageHash'])||pkg.schema!=='eternyx-wasm-project-build-package-v1')invalid();
 const m=pkg.manifest;
 if(!exact(m,['schema','scope','plan'])||m.schema!=='eternyx-wasm-project-build-review-v1'||!exact(m.scope,['actor','tenant'])||!id(m.scope.actor)||!id(m.scope.tenant))invalid();
 const plan=compileWasmProject(m.plan?.request),evidence=expectedEvidence(plan);
 if(!same(plan,m.plan)||hash(m)!==pkg.reviewHash||!same(pkg.artifacts,plan.modules.map(m=>m.artifact)))deny('BUILD_PACKAGE_SOURCE_MISMATCH');
 if(evidence.buildGate!=='passed'||!same(pkg.receipt,receiptFor(plan,pkg.reviewHash,evidence)))deny('BUILD_PACKAGE_EVIDENCE_MISMATCH');
 const {packageHash,...body}=pkg;if(hash(body)!==packageHash)deny('BUILD_PACKAGE_DIGEST_MISMATCH');
 return {state:'evidence_consistent',packageHash,artifacts:pkg.artifacts.map(a=>({name:a.name,bytes:a.bytes,sha256:a.sha256})),tests:evidence.tests.length,historicalExecutionAuthenticated:false};
}
export function replayControlledBuildPackage(pkg,confirmation){
 verifyControlledBuildPackage(pkg);
 if(confirmation!=='REPLAY '+pkg.packageHash)deny('BUILD_APPROVAL_REQUIRED');
 const p=copy(pkg),scope=p.manifest.scope,runtime=createControlledBuildRuntime({mode:'local-rehearsal',scope});
 const r=runtime.prepare(scope,p.manifest.plan.request),done=runtime.execute(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
 if(done.state!=='completed'||!same(done.result,p.receipt))deny('BUILD_REPLAY_MISMATCH');
 const reproduced=runtime.exportPackage(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
 if(!same(reproduced,p))deny('BUILD_REPLAY_MISMATCH');
 return {state:'reproduced',packageHash:p.packageHash,receipt:done.result,externalActions:false};
}
