import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createIsolatedCompute,inspectWasmProgram,verifyIsolatedReceipt} from './isolated-wasm-compute.mjs';

// Trusted local coordination only. One parent review authorizes its exact
// derived child programs; no provider, network, arbitrary code or auto-retry.
const fail=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const int=(n,a,b)=>Number.isSafeInteger(n)&&n>=a&&n<=b;
const label=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,32}$/.test(v);
const scopeOK=s=>exact(s,['actor','tenant'])&&Object.values(s).every(label);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const clone=structuredClone;
const ttl=300000, maxTasks=6,maxUnits=128,maxBytes=32768;
const roles=['arithmetic','logic','mixed'];
function classify(instructions){
 const a=instructions.some(x=>['add','sub','mul'].includes(x.op));
 const b=instructions.some(x=>['and','or','xor','eq','lt','select'].includes(x.op));
 return a&&b?'mixed':b?'logic':'arithmetic';
}
export function inspectWorkforceGraph(graph){
 if(!exact(graph,['objective','tasks'])||typeof graph.objective!=='string'||!graph.objective.trim()||
 !/^[\x20-\x7e]{1,120}$/.test(graph.objective)||!Array.isArray(graph.tasks)||graph.tasks.length<1||graph.tasks.length>maxTasks)fail('INVALID_GRAPH');
 const known=new Set(),allocation=[],usage=Object.fromEntries(roles.map(r=>[r,0]));
 let total=0;
 for(const t of graph.tasks){
  if(!exact(t,['id','inputs','instructions'])||!label(t.id)||known.has(t.id)||!Array.isArray(t.inputs)||t.inputs.length>8)fail('INVALID_TASK');
  const dependencies=[];
  const placeholders=Array.from(t.inputs,v=>{
   if(exact(v,['literal'])&&int(v.literal,-2147483648,2147483647))return v.literal;
   if(exact(v,['from'])&&typeof v.from==='string'&&known.has(v.from)){if(!dependencies.includes(v.from))dependencies.push(v.from);return 0;}
   fail('INVALID_INPUT_BINDING');
  });
  const meta=inspectWasmProgram({inputs:placeholders,instructions:t.instructions});
  const role=classify(t.instructions);
  total+=meta.instructionCount;usage[role]+=meta.instructionCount;
  if(total>maxUnits)fail('WORKFORCE_BUDGET');
  allocation.push({id:t.id,role,dependencies,instructionCount:meta.instructionCount,moduleHash:meta.moduleHash});
  known.add(t.id);
 }
 const encoded=JSON.stringify(graph);
 if(Buffer.byteLength(encoded)>maxBytes||!same(graph,JSON.parse(encoded)))fail('INVALID_GRAPH_JSON');
 return {schema:'eternyx-wasm-allocation-v1',allocation,usage,totalInstructions:total,maxInstructions:maxUnits,requiresApproval:true};
}
function bind(task,results){
 return {inputs:task.inputs.map(v=>Object.hasOwn(v,'literal')?v.literal:results.get(v.from).receipt.value),instructions:task.instructions};
}
function resultBody(manifest,tasks){
 return {schema:'eternyx-wasm-workforce-result-v1',reviewHash:hash(manifest),tasks,externalActions:false};
}
export function verifyWasmWorkforce(manifest,result,reviewHash){
 try{
  if(!exact(manifest,['schema','scope','eventId','graph','plan','expiresAt'])||manifest.schema!=='eternyx-wasm-workforce-review-v1'||!scopeOK(manifest.scope)||!label(manifest.eventId)||!int(manifest.expiresAt,ttl,Number.MAX_SAFE_INTEGER)||hash(manifest)!==reviewHash||
   !same(inspectWorkforceGraph(manifest.graph),manifest.plan)||!exact(result,['schema','reviewHash','tasks','externalActions','resultHash'])||
   !Array.isArray(result.tasks)||result.tasks.length!==manifest.graph.tasks.length)return false;
  const prior=new Map();
  for(const [index,task] of manifest.graph.tasks.entries()){
   const item=result.tasks[index],allocation=manifest.plan.allocation[index],program=bind(task,prior);
   if(!exact(item,['id','role','dependencies','childManifest','childReviewHash','receipt'])||item.id!==task.id||item.role!==allocation.role||
    !same(item.dependencies,allocation.dependencies.map(id=>({id,resultHash:prior.get(id).receipt.resultHash}))))return false;
   const m=item.childManifest;
   if(!m||m.eventId!==task.id||!same(m.scope,manifest.scope)||!same(m.program,program)||m.moduleHash!==allocation.moduleHash||
     !int(m.expiresAt,manifest.expiresAt,Math.min(Number.MAX_SAFE_INTEGER,manifest.expiresAt+ttl))||
     !verifyIsolatedReceipt(m,item.receipt,item.childReviewHash))return false;
   prior.set(task.id,item);
  }
  const body=resultBody(manifest,result.tasks);
  return same(result,{...body,resultHash:hash(body)});
 }catch{return false;}
}
export function createWasmWorkforce({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')fail('WORKFORCE_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!int(maxRuns,1,16))fail('WORKFORCE_CONFIG');
 const owner=clone(scope),records=new Map(),events=new Map();let last=-1;
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-ttl)||t<last)fail('INVALID_CLOCK');last=t;return t;}
 function check(ctx){if(!scopeOK(ctx)||!same(owner,ctx))fail('WORKFORCE_SCOPE');}
 function get(ctx,id){check(ctx);const r=records.get(id);if(!r)fail('WORKFORCE_NOT_FOUND');
  if(r.state==='awaiting_review'&&now()>=r.manifest.expiresAt)r.state='expired';return r;}
 function prepare(ctx,request){
  check(ctx);if(!exact(request,['eventId','graph'])||!label(request.eventId))fail('WORKFORCE_REQUEST');
  const plan=inspectWorkforceGraph(request.graph),graph=clone(request.graph);
  if(events.has(request.eventId)){
   const r=get(ctx,events.get(request.eventId));if(!same(r.manifest.graph,graph))fail('WORKFORCE_EVENT_CONFLICT');return clone(r);
  }
  if(records.size>=maxRuns)fail('WORKFORCE_CAPACITY');
  const manifest={schema:'eternyx-wasm-workforce-review-v1',scope:clone(owner),eventId:request.eventId,graph,plan,expiresAt:now()+ttl};
  const r={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',result:null,error:null};
  records.set(r.id,r);events.set(request.eventId,r.id);return clone(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))fail('WORKFORCE_APPROVAL');
  const r=get(ctx,approval.id);
  if(r.state!=='awaiting_review')fail('WORKFORCE_INACTIVE');
  if(r.reviewHash!==approval.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)fail('WORKFORCE_APPROVAL');
  const m=r.manifest;
  if(now()>=m.expiresAt){r.state='expired';fail('WORKFORCE_INACTIVE');}
  r.state='running';
  const prior=new Map(),tasks=[];
  try{
   const vm=createIsolatedCompute({mode:'local-rehearsal',scope:owner,clock:now,maxRuns:maxTasks});
   for(const [index,t] of m.graph.tasks.entries()){
    if(now()>=m.expiresAt)fail('WORKFORCE_EXPIRED');
    const a=m.plan.allocation[index],program=bind(t,prior);
    const child=vm.prepare(owner,{eventId:t.id,program});
    if(child.manifest.moduleHash!==a.moduleHash||now()>=m.expiresAt)fail('WORKFORCE_CHILD_BOUNDARY');
    // This delegation is authorized by the exact parent graph, including the
    // deterministic input-binding rules. No independent user grant is implied.
    const done=vm.execute(owner,{id:child.id,reviewHash:child.reviewHash,confirmation:'APPROVE '+child.reviewHash});
    if(done.state!=='completed'||!verifyIsolatedReceipt(child.manifest,done.result,child.reviewHash))fail('WORKFORCE_CHILD_FAILED');
    if(now()>=m.expiresAt)fail('WORKFORCE_EXPIRED');
    const item={id:t.id,role:a.role,dependencies:a.dependencies.map(id=>({id,resultHash:prior.get(id).receipt.resultHash})),childManifest:child.manifest,childReviewHash:child.reviewHash,receipt:done.result};
    prior.set(t.id,item);tasks.push(item);
   }
   const body=resultBody(m,tasks),result={...body,resultHash:hash(body)};
   if(!verifyWasmWorkforce(m,result,r.reviewHash))fail('WORKFORCE_VERIFY');
   if(now()>=m.expiresAt)fail('WORKFORCE_EXPIRED');
   r.result=result;r.state='completed';
  }catch(e){r.state='failed';r.error=e.message==='WORKFORCE_EXPIRED'?'WORKFORCE_EXPIRED':'WORKFORCE_FAILED';}
  return clone(r);
 }
 function cancel(ctx,id){const r=get(ctx,id);if(r.state!=='awaiting_review')fail('WORKFORCE_INACTIVE');r.state='cancelled';return clone(r);}
 return Object.freeze({prepare,execute,cancel,inspect:(ctx,id)=>clone(get(ctx,id)),status:ctx=>{check(ctx);return {retained:records.size,maxRuns,maxTasks,maxUnits};}});
}
