import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from './knowledge-mission.mjs';
import {CONTEXT_CONSENT} from './contextual-memory.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=(v,max=24)=>typeof v==='string'&&v.length<=max&&/^[A-Za-z0-9_-]+$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const TTL=300000;
function copy(v){
 let c,s;try{c=structuredClone(v);s=JSON.stringify(c);}catch{deny('COGNITIVE_BRIDGE_INVALID_DATA');}
 if(typeof s!=='string'||Buffer.byteLength(s)>65536||!same(c,JSON.parse(s)))deny('COGNITIVE_BRIDGE_INVALID_DATA');return c;
}
function resultFor(manifest,missionResult){
 const body={schema:'eternyx-cognitive-mission-result-v1',reviewHash:hash(manifest),decisionResultHash:manifest.decision.resultHash,selectedIds:manifest.decision.selectedIds,missionResult,modelUsed:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
function decisionFor(ledger,owner,id){
 const r=ledger.inspect(id);
 if(r.state!=='completed'||!r.manifest||!same(r.manifest.scope,owner)||r.eventId!==id||r.result?.report?.state!=='candidate_for_manual_review')deny('COGNITIVE_BRIDGE_DECISION_DENIED');
 const v=ledger.verifyReceipt(id,r.result);
 if(!v.historical||v.currentEvidence!=='matches_reviewed_snapshot'||r.currentEvidence!=='matches_reviewed_snapshot')deny('COGNITIVE_BRIDGE_STALE_DECISION');
 const selected=r.result.report.strategy?.best?.selected;
 if(!Array.isArray(selected)||selected.length<1||selected.length>4||!selected.every(x=>label(x))||new Set(selected).size!==selected.length)deny('COGNITIVE_BRIDGE_DECISION_DENIED');
 return {r,selected};
}
function build(ledger,memoryStore,owner,input){
 if(!exact(input,['eventId','decisionEventId','objective','mappings','consent'])||!label(input.eventId)||!label(input.decisionEventId,64)||input.consent!==CONTEXT_CONSENT||!Array.isArray(input.mappings)||input.mappings.length<1||input.mappings.length>4)deny('COGNITIVE_BRIDGE_INVALID_REQUEST');
 const {r,selected}=decisionFor(ledger,owner,input.decisionEventId),selectedSet=new Set(selected),by=new Map();
 for(const m of input.mappings){
  if(!exact(m,['optionId','goal','refs','query'])||!selectedSet.has(m.optionId)||by.has(m.optionId))deny('COGNITIVE_BRIDGE_MAPPING_DENIED');
  by.set(m.optionId,m);
 }
 if(by.size!==selected.length)deny('COGNITIVE_BRIDGE_MAPPING_DENIED');
 const options=new Map(r.manifest.problem.strategy.baseline.options.map(o=>[o.id,o]));
 const request={eventId:input.eventId,objective:input.objective,objectives:selected.map(id=>{
  const m=by.get(id),o=options.get(id);
  if(!o||!o.dependsOn.every(x=>selectedSet.has(x)))deny('COGNITIVE_BRIDGE_DEPENDENCY_DENIED');
  return {id,goal:m.goal,refs:m.refs,query:m.query,dependsOn:[...o.dependsOn]};
 }),consent:input.consent};
 const child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope:owner,clock:()=>0});
 let mission;try{mission=child.prepare(request).manifest;}finally{child.close();}
 const manifest={schema:'eternyx-cognitive-mission-review-v1',scope:owner,eventId:input.eventId,decision:{eventId:r.eventId,reviewHash:r.reviewHash,resultHash:r.result.resultHash,selectedIds:[...selected]},mission,policy:{explicitMappingsOnly:true,decisionAuthenticatesTaskSemantics:false,externalActions:false}};
 if(Buffer.byteLength(JSON.stringify(manifest))>131072)deny('COGNITIVE_BRIDGE_MANIFEST_LIMIT');
 return {manifest,request};
}
// Verify against the trusted reviewed manifest; this does not authenticate
// historical worker identity or prove that task semantics fulfill an option.
export function verifyCognitiveMissionResult(manifest,result){
 try{
  if(manifest.schema!=='eternyx-cognitive-mission-review-v1'||!same(manifest.scope,manifest.mission.scope)||manifest.eventId!==manifest.mission.eventId||
   !same(manifest.decision.selectedIds,manifest.mission.plans.map(p=>p.id))||!verifyKnowledgeMissionResult(manifest.mission,result.missionResult))return false;
  return same(resultFor(manifest,result.missionResult),result);
 }catch{return false;}
}
export function createCognitiveMissionBridge({mode='locked',scope,memoryStore,cognitiveMemory,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COGNITIVE_BRIDGE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(v=>label(v,64))||!memoryStore||typeof memoryStore.scope!=='function'||!cognitiveMemory||typeof cognitiveMemory.inspect!=='function'||typeof cognitiveMemory.verifyReceipt!=='function'||typeof clock!=='function')deny('COGNITIVE_BRIDGE_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},reviews=new Map();let last=-1,active=null,closed=false;
 function now(){if(closed)deny('COGNITIVE_BRIDGE_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('COGNITIVE_BRIDGE_CLOCK');last=t;return t;}
 const view=e=>structuredClone(e.record);
 function get(id){const t=now(),e=reviews.get(id);if(!e)deny('COGNITIVE_BRIDGE_UNKNOWN_REVIEW');if(e.record.state==='awaiting_review'&&t>=e.record.expiresAt)e.record.state='expired';return e;}
 function prepare(input){
  const t=now(),p=copy(input),{manifest,request}=build(cognitiveMemory,memoryStore,owner,p),reviewHash=hash(manifest);
  if(reviews.has(p.eventId)){const e=get(p.eventId);if(e.record.reviewHash!==reviewHash)deny('COGNITIVE_BRIDGE_EVENT_CONFLICT');return view(e);}
  if(reviews.size>=8)deny('COGNITIVE_BRIDGE_CAPACITY');
  const e={input:p,request,child:null,record:{manifest,reviewHash,state:'awaiting_review',expiresAt:t+TTL,result:null,error:null}};
  reviews.set(p.eventId,e);return view(e);
 }
 function fresh(e){try{return same(build(cognitiveMemory,memoryStore,owner,e.input).manifest,e.record.manifest);}catch{return false;}}
 async function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('COGNITIVE_BRIDGE_INVALID_APPROVAL');
  const e=get(req.eventId),r=e.record;
  if(r.state!=='awaiting_review')deny('COGNITIVE_BRIDGE_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('COGNITIVE_BRIDGE_APPROVAL_REQUIRED');
  if(active)deny('COGNITIVE_BRIDGE_BUSY');
  if(!fresh(e)){r.state='invalidated';r.error='STALE_DECISION_OR_TASK_EVIDENCE';return view(e);}
  if(now()>=r.expiresAt){r.state='expired';return view(e);}
  active=e;r.state='running';
  try{
   e.child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope:owner,clock:now});
   const p=e.child.prepare(e.request);
   if(!same(p.manifest,r.manifest.mission))deny('COGNITIVE_BRIDGE_CHANGED_MISSION');
   if(now()>=r.expiresAt){r.state='expired';return view(e);}
   const done=await e.child.execute({eventId:e.request.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
   if(r.state==='cancelled')return view(e);
   if(done.state!=='completed'){r.state=done.state==='invalidated'?'invalidated':'failed';r.error=done.error??'COGNITIVE_BRIDGE_CHILD_FAILED';return view(e);}
   if(now()>=r.expiresAt){r.state='expired';return view(e);}
   if(!fresh(e)){r.state='invalidated';r.error='STALE_DECISION_OR_TASK_EVIDENCE';return view(e);}
   const result=resultFor(r.manifest,done.result);
   if(!verifyCognitiveMissionResult(r.manifest,result))deny('COGNITIVE_BRIDGE_RESULT_DENIED');
   r.result=result;r.state='completed';
  }catch{if(r.state!=='cancelled'){r.state='failed';r.error='COGNITIVE_BRIDGE_EXECUTION_FAILED';}}
  finally{try{e.child?.close();}finally{e.child=null;active=null;}}
  return view(e);
 }
 function cancel(id){const e=get(id),r=e.record;if(!['awaiting_review','running'].includes(r.state))deny('COGNITIVE_BRIDGE_INACTIVE');if(r.state==='running')e.child.cancel(e.request.eventId);r.state='cancelled';return view(e);}
 function close(){if(active)deny('COGNITIVE_BRIDGE_BUSY');if(closed)return;for(const e of reviews.values())if(e.record.state==='awaiting_review')e.record.state='cancelled';closed=true;}
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),close});
}
