import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from './knowledge-mission.mjs';
import {solveDecision,verifyDecisionReport} from './cognitive-decision.mjs';
import {CONTEXT_CONSENT} from './contextual-memory.mjs';
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,24}$/.test(v);
const scopeLabel=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny=code=>{throw Error(code);};
const TTL=300000;
function build(memoryStore,scope,input){
 if(!exact(input,['eventId','objective','candidates','budget','conflicts','consent'])||!label(input.eventId)||input.consent!==CONTEXT_CONSENT||
 typeof input.objective!=='string'||!input.objective.trim()||!input.objective.isWellFormed()||input.objective.includes('\0')||Buffer.byteLength(input.objective)>2000||
 !Array.isArray(input.candidates)||input.candidates.length<1||input.candidates.length>4||!integer(input.budget,0,100000)||!Array.isArray(input.conflicts))deny('INVALID_ADAPTIVE_MISSION');
 const ids=new Set();
 for(const c of input.candidates){
  if(!exact(c,['id','goal','refs','query','dependsOn','cost','value','required'])||!label(c.id)||ids.has(c.id)||!integer(c.cost,1,100000)||!integer(c.value,0,100000)||typeof c.required!=='boolean'||!Array.isArray(c.dependsOn)||c.dependsOn.length>3||!Array.from(c.dependsOn).every(label)||new Set(c.dependsOn).size!==c.dependsOn.length)deny('INVALID_ADAPTIVE_CANDIDATE');
  ids.add(c.id);
 }
 const problem={budget:input.budget,options:input.candidates.map(({id,cost,value,required,dependsOn})=>({id,cost,value,required,dependsOn})),conflicts:input.conflicts};
 const decision=solveDecision(problem);
 if(!verifyDecisionReport(problem,decision))deny('ADAPTIVE_DECISION_DENIED');
 const selectedIds=decision.best?.selected??[];
 const selected=new Set(selectedIds);
 // Validate every candidate independently, including deferred candidates.
 // An invalid optional record must not silently disappear from the review.
 const candidates=input.candidates.map(c=>{
  const child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope,clock:()=>0});
  try{
   const {manifest}=child.prepare({eventId:c.id,objective:input.objective,objectives:[{id:c.id,goal:c.goal,refs:c.refs,query:c.query,dependsOn:[]}],consent:input.consent});
   return {id:c.id,cost:c.cost,value:c.value,required:c.required,dependsOn:c.dependsOn,knowledge:manifest.plans[0].manifest};
  }finally{child.close();}
 });
 const request={eventId:input.eventId,objective:input.objective,objectives:input.candidates.filter(c=>selected.has(c.id)).map(({id,goal,refs,query,dependsOn})=>({id,goal,refs,query,dependsOn})),consent:input.consent};
 let mission=null,state=!decision.best?'infeasible':selected.size?'selected':'empty_selection';
 if(state==='selected'){
  const count=candidates.filter(c=>selected.has(c.id)).reduce((n,c)=>n+c.knowledge.mission.tasks.length,0);
  if(count>8)state='task_limit_exceeded';
  else{
   const child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope,clock:()=>0});
   try{mission=child.prepare(request).manifest;}finally{child.close();}
  }
 }
 const manifest={schema:'eternyx-adaptive-mission-v1',scope,eventId:input.eventId,objective:input.objective,problem,candidates,decision,
  selectedIds,deferredIds:candidates.filter(c=>!selected.has(c.id)).map(c=>c.id),selectionState:state,mission,
  policy:{costUnit:'operator-defined-resource-unit',valueUnit:'operator-defined-utility-unit',taskLimit:8,maxParallel:2}};
 if(Buffer.byteLength(JSON.stringify(manifest))>131072)deny('ADAPTIVE_MANIFEST_LIMIT');
 return {manifest,request};
}
function resultFor(manifest,missionResult){
 const body={schema:'eternyx-adaptive-mission-result-v1',reviewHash:hash(manifest),decisionHash:hash(manifest.decision),selectedIds:manifest.selectedIds,
  deferredIds:manifest.deferredIds,allocatedCost:manifest.decision.best.cost,allocatedValue:manifest.decision.best.value,
  remainingBudget:manifest.decision.remainingBudget,missionResult,actualResourceUsageMeasured:false,modelUsed:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function verifyAdaptiveMissionResult(manifest,result){
 try{
  if(manifest.selectionState!=='selected'||!verifyDecisionReport(manifest.problem,manifest.decision)||!isDeepStrictEqual(manifest.selectedIds,manifest.decision.best.selected)||!manifest.mission||
   !isDeepStrictEqual(manifest.deferredIds,manifest.candidates.filter(c=>!manifest.selectedIds.includes(c.id)).map(c=>c.id))||
   !isDeepStrictEqual(manifest.mission.plans.map(p=>p.id).sort(),[...manifest.selectedIds].sort())||
   !verifyKnowledgeMissionResult(manifest.mission,result.missionResult))return false;
  return isDeepStrictEqual(resultFor(manifest,result.missionResult),result);
 }catch{return false;}
}
export function createAdaptiveMissionController({mode='locked',memoryStore,scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('ADAPTIVE_MISSION_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(scopeLabel)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('INVALID_ADAPTIVE_CONFIG');
 const owner=structuredClone(scope),reviews=new Map();
 let last=-1,active=null,closed=false;
 function now(){if(closed)deny('ADAPTIVE_CLOSED');const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 function get(id){const t=now(),e=reviews.get(id);if(!e)deny('ADAPTIVE_REVIEW_DENIED');if(e.record.state==='awaiting_review'&&t>=e.record.expiresAt)e.record.state='expired';return e;}
 const view=e=>structuredClone(e.record);
 function prepare(input){
  const t=now(),copy=structuredClone(input),{manifest,request}=build(memoryStore,owner,copy),reviewHash=hash(manifest);
  if(reviews.has(copy.eventId)){const e=get(copy.eventId);if(e.record.reviewHash!==reviewHash)deny('ADAPTIVE_EVENT_CONFLICT');return view(e);}
  if(reviews.size>=8)deny('ADAPTIVE_CAPACITY');
  const e={input:copy,request,child:null,record:{state:manifest.selectionState==='selected'?'awaiting_review':'not_executable',manifest,reviewHash,expiresAt:t+TTL,result:null,error:null}};
  reviews.set(copy.eventId,e);return view(e);
 }
 function fresh(e){try{return isDeepStrictEqual(build(memoryStore,owner,e.input).manifest,e.record.manifest);}catch{return false;}}
 async function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('INVALID_ADAPTIVE_APPROVAL');
  const e=get(req.eventId),r=e.record;
  if(r.state!=='awaiting_review')deny('ADAPTIVE_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('ADAPTIVE_APPROVAL_REQUIRED');
  if(active)deny('ADAPTIVE_BUSY');
  if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';return view(e);}
  if(now()>=r.expiresAt){r.state='expired';return view(e);}
  r.state='running';active=e;
  try{
   e.child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope:owner,clock:now});
   const p=e.child.prepare(e.request);
   if(!isDeepStrictEqual(p.manifest,r.manifest.mission))deny('ADAPTIVE_MISSION_CHANGED');
   if(now()>=r.expiresAt){r.state='expired';return view(e);}
   const done=await e.child.execute({eventId:e.request.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
   if(r.state==='cancelled')return view(e);
   if(done.state!=='completed'){r.state=done.state==='invalidated'?'invalidated':'failed';r.error=done.error??'ADAPTIVE_CHILD_FAILED';return view(e);}
   if(now()>=r.expiresAt){r.state='expired';return view(e);}
   if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';return view(e);}
   const result=resultFor(r.manifest,done.result);
   if(!verifyAdaptiveMissionResult(r.manifest,result))deny('ADAPTIVE_RESULT_DENIED');
   r.result=result;r.state='completed';
  }catch{if(r.state!=='cancelled'){r.state='failed';r.error='ADAPTIVE_EXECUTION_FAILED';}}
  finally{try{e.child?.close();}finally{e.child=null;active=null;}}
  return view(e);
 }
 function cancel(id){const e=get(id),r=e.record;if(!['awaiting_review','running'].includes(r.state))deny('ADAPTIVE_INACTIVE');if(r.state==='running')e.child.cancel(e.request.eventId);r.state='cancelled';return view(e);}
 function close(){if(active)deny('ADAPTIVE_BUSY');if(closed)return;for(const e of reviews.values())if(e.record.state==='awaiting_review')e.record.state='cancelled';closed=true;}
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),close});
}
