import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createWasmWorkforce,inspectWorkforceGraph,verifyWasmWorkforce} from './wasm-workforce.mjs';

// Local reusable workflow definitions. No external actions or dynamic code.
const fail=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const int=(n,a,b)=>Number.isSafeInteger(n)&&n>=a&&n<=b;
const i32=n=>int(n,-2147483648,2147483647);
const name=v=>typeof v==='string'&&/^[a-z][a-z0-9_-]{0,23}$/.test(v)&&!['constructor','prototype','__proto__'].includes(v);
const label=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,32}$/.test(v);
const scopeOK=s=>exact(s,['actor','tenant'])&&Object.values(s).every(label);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const clone=structuredClone;
const schema='eternyx-compute-template-v1',maxBytes=32768,ttl=300000;
function jsonCopy(x){
 const text=JSON.stringify(x);
 if(typeof text!=='string'||Buffer.byteLength(text)>maxBytes)fail('WORKFLOW_SIZE');
 const copy=JSON.parse(text);
 if(!same(copy,x))fail('WORKFLOW_JSON');
 return copy;
}
function literalOrParam(v,params){
 if(exact(v,['literal'])&&i32(v.literal))return v.literal;
 if(exact(v,['param'])&&name(v.param)&&Object.hasOwn(params,v.param))return params[v.param];
 fail('WORKFLOW_BINDING');
}
function compile(template,args){
 if(!exact(template,['schema','name','objective','parameters','tasks','outputs','assertions'])||template.schema!==schema||!name(template.name)||
 !Array.isArray(template.parameters)||template.parameters.length>8||!Array.isArray(template.tasks)||template.tasks.length<1||template.tasks.length>6||
 !Array.isArray(template.outputs)||template.outputs.length<1||template.outputs.length>6||!Array.isArray(template.assertions)||template.assertions.length>6)fail('WORKFLOW_TEMPLATE');
 const paramNames=new Set();
 for(const p of template.parameters){
  if(!exact(p,['name','min','max'])||!name(p.name)||paramNames.has(p.name)||!i32(p.min)||!i32(p.max)||p.min>p.max)fail('WORKFLOW_PARAMETER');
  paramNames.add(p.name);
 }
 if(!exact(args,[...paramNames]))fail('WORKFLOW_ARGUMENTS');
 for(const p of template.parameters)if(!int(args[p.name],p.min,p.max))fail('WORKFLOW_ARGUMENT_RANGE');
 const taskIds=new Set(),usedParams=new Set();
 const tasks=template.tasks.map(t=>{
  if(!exact(t,['id','inputs','instructions'])||!name(t.id)||taskIds.has(t.id)||!Array.isArray(t.inputs)||t.inputs.length>8)fail('WORKFLOW_TASK');
  const inputs=t.inputs.map(v=>{
   if(exact(v,['from'])&&typeof v.from==='string'&&taskIds.has(v.from))return {from:v.from};
   if(exact(v,['param']))usedParams.add(v.param);
   return {literal:literalOrParam(v,args)};
  });
  taskIds.add(t.id);return {id:t.id,inputs,instructions:clone(t.instructions)};
 });
 const graph={objective:template.objective,tasks},plan=inspectWorkforceGraph(graph);
 const outputNames=new Set();
 for(const o of template.outputs){
  if(!exact(o,['name','from'])||!name(o.name)||outputNames.has(o.name)||!taskIds.has(o.from))fail('WORKFLOW_OUTPUT');
  outputNames.add(o.name);
 }
 const assertionNames=new Set(),rules=[];
 for(const a of template.assertions){
  if(!exact(a,['name','output','equals'])||!name(a.name)||assertionNames.has(a.name)||!outputNames.has(a.output))fail('WORKFLOW_ASSERTION');
  if(exact(a.equals,['param']))usedParams.add(a.equals.param);
  rules.push({name:a.name,output:a.output,expected:literalOrParam(a.equals,args)});
  assertionNames.add(a.name);
 }
 if([...paramNames].some(p=>!usedParams.has(p)))fail('WORKFLOW_UNUSED_PARAMETER');
 return {graph,plan,rules};
}
// Pure preparation: validate, resolve named parameters, and fingerprint the
// definition and the concrete invocation. No evaluation or approval.
export function previewComputeWorkflow(template,args){
 const t=jsonCopy(template),a=jsonCopy(args),{graph,plan,rules}=compile(t,a);
 return {schema:'eternyx-compute-preview-v1',templateHash:hash(t),argumentsHash:hash(a),graph,plan,outputs:clone(t.outputs),assertions:rules,requiresApproval:true};
}
function reportFor(manifest,result){
 const taskResults=new Map(result.tasks.map(t=>[t.id,t.receipt]));
 const outputs=manifest.preview.outputs.map(o=>({name:o.name,taskId:o.from,value:taskResults.get(o.from).value,receiptHash:taskResults.get(o.from).resultHash}));
 const byName=new Map(outputs.map(o=>[o.name,o.value]));
 const checks=manifest.preview.assertions.map(a=>({name:a.name,output:a.output,expected:a.expected,actual:byName.get(a.output),matches:byName.get(a.output)===a.expected}));
 const body={schema:'eternyx-compute-workflow-result-v1',reviewHash:hash(manifest),workforceResult:result,outputs,checks,allMatch:checks.every(c=>c.matches),externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function verifyComputeWorkflow(manifest,result,reviewHash){
 try{
  if(!exact(manifest,['schema','scope','eventId','template','arguments','preview','childManifest','childReviewHash'])||manifest.schema!=='eternyx-compute-workflow-review-v1'||
   !scopeOK(manifest.scope)||!label(manifest.eventId)||hash(manifest)!==reviewHash||
   !same(previewComputeWorkflow(manifest.template,manifest.arguments),manifest.preview)||
   !exact(result,['schema','reviewHash','workforceResult','outputs','checks','allMatch','externalActions','resultHash']))return false;
  const child=manifest.childManifest;
  if(!child||child.eventId!==manifest.eventId||!same(child.scope,manifest.scope)||!same(child.graph,manifest.preview.graph)||!same(child.plan,manifest.preview.plan)||
   !verifyWasmWorkforce(child,result.workforceResult,manifest.childReviewHash))return false;
  return same(result,reportFor(manifest,result.workforceResult));
 }catch{return false;}
}
export function createComputeWorkflows({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')fail('WORKFLOW_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!int(maxRuns,1,16))fail('WORKFLOW_CONFIG');
 const owner=clone(scope),records=new Map(),events=new Map();let last=-1;
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-ttl)||t<last)fail('INVALID_CLOCK');last=t;return t;}
 const workforce=createWasmWorkforce({mode,scope:owner,clock:now,maxRuns});
 function check(ctx){if(!scopeOK(ctx)||!same(ctx,owner))fail('WORKFLOW_SCOPE');}
 function get(ctx,id){
  check(ctx);const r=records.get(id);if(!r)fail('WORKFLOW_UNKNOWN');
  if(r.state==='awaiting_review'&&now()>=r.manifest.childManifest.expiresAt)r.state='expired';return r;
 }
 function prepare(ctx,request){
  check(ctx);
  if(!exact(request,['eventId','template','arguments'])||!label(request.eventId))fail('WORKFLOW_REQUEST');
  const template=jsonCopy(request.template),args=jsonCopy(request.arguments),preview=previewComputeWorkflow(template,args);
  if(events.has(request.eventId)){
   const r=get(ctx,events.get(request.eventId));
   if(!same(r.manifest.template,template)||!same(r.manifest.arguments,args))fail('WORKFLOW_EVENT_CONFLICT');
   return clone(r);
  }
  if(records.size>=maxRuns)fail('WORKFLOW_CAPACITY');
  const child=workforce.prepare(owner,{eventId:request.eventId,graph:preview.graph});
  const manifest={schema:'eternyx-compute-workflow-review-v1',scope:clone(owner),eventId:request.eventId,template,arguments:args,preview,childManifest:child.manifest,childReviewHash:child.reviewHash};
  const r={id:child.id,manifest,reviewHash:hash(manifest),state:'awaiting_review',result:null,error:null};
  records.set(r.id,r);events.set(request.eventId,r.id);return clone(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))fail('WORKFLOW_APPROVAL');
  const r=get(ctx,approval.id),m=r.manifest;
  if(r.state!=='awaiting_review')fail('WORKFLOW_INACTIVE');
  if(approval.reviewHash!==r.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(m)!==r.reviewHash)fail('WORKFLOW_APPROVAL');
  if(now()>=m.childManifest.expiresAt){r.state='expired';fail('WORKFLOW_INACTIVE');}
  r.state='running';
  try{
   // Internal delegation is scoped by the exact parent manifest, not a second
   // user authorization. Recheck the original child review before dispatch.
   const child=workforce.inspect(owner,r.id);
   if(child.reviewHash!==m.childReviewHash||!same(child.manifest,m.childManifest))fail('WORKFLOW_CHILD');
   const done=workforce.execute(owner,{id:r.id,reviewHash:m.childReviewHash,confirmation:'APPROVE '+m.childReviewHash});
   if(done.state!=='completed'||!verifyWasmWorkforce(m.childManifest,done.result,m.childReviewHash))fail('WORKFLOW_CHILD');
   const result=reportFor(m,done.result);
   if(!verifyComputeWorkflow(m,result,r.reviewHash))fail('WORKFLOW_VERIFY');
   if(now()>=m.childManifest.expiresAt)fail('WORKFLOW_EXPIRED');
   // A mismatch is a valid checked result, not an execution failure.
   r.result=result;r.state='completed';
  }catch(e){r.state='failed';r.error=e.message==='WORKFLOW_EXPIRED'?'WORKFLOW_EXPIRED':'WORKFLOW_FAILED';}
  return clone(r);
 }
 function cancel(ctx,id){
  const r=get(ctx,id);if(r.state!=='awaiting_review')fail('WORKFLOW_INACTIVE');
  workforce.cancel(owner,id);r.state='cancelled';return clone(r);
 }
 return Object.freeze({prepare,execute,cancel,inspect:(ctx,id)=>clone(get(ctx,id)),status:ctx=>{check(ctx);return {retained:records.size,maxRuns};}});
}
