import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createKnowledgePlanner} from './knowledge-planner.mjs';
import {CONTEXT_CONSENT} from './contextual-memory.mjs';
import {createGraphSession,validateGraph} from './graph.mjs';
import {verifyLocalReceipt} from './core.mjs';
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,24}$/.test(v);
const scopeLabel=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const deny=code=>{throw Error(code);};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const TTL=300000;
function compile(memoryStore,scope,request){
 if(!exact(request,['eventId','objective','objectives','consent'])||!label(request.eventId)||request.consent!==CONTEXT_CONSENT||
 typeof request.objective!=='string'||!request.objective.trim()||!request.objective.isWellFormed()||request.objective.includes('\0')||Buffer.byteLength(request.objective)>2000||
 !Array.isArray(request.objectives)||request.objectives.length<1||request.objectives.length>4)deny('INVALID_KNOWLEDGE_MISSION');
 const ids=new Set();
 for(const o of request.objectives){
  if(!exact(o,['id','goal','refs','query','dependsOn'])||!label(o.id)||ids.has(o.id)||!Array.isArray(o.dependsOn)||o.dependsOn.length>3||!Array.from(o.dependsOn).every(label)||new Set(o.dependsOn).size!==o.dependsOn.length)deny('INVALID_KNOWLEDGE_OBJECTIVE');
  ids.add(o.id);
 }
 for(const o of request.objectives)if(o.dependsOn.some(id=>!ids.has(id)||id===o.id))deny('INVALID_KNOWLEDGE_DEPENDENCY');
 // Reuse the existing strict typed-knowledge compiler; never execute its
 // child reviews. Their plans become inputs to one reviewed graph.
 const planner=createKnowledgePlanner({mode:'offline-review',memoryStore,scope,clock:()=>0,maxReviews:4});
 let plans;
 try{plans=request.objectives.map(o=>{
  const {manifest}=planner.prepare({eventId:o.id,goal:o.goal,refs:o.refs,query:o.query,consent:request.consent});
  return {id:o.id,dependsOn:[...o.dependsOn],manifest};
 });}finally{planner.close();}
 const byId=new Map(plans.map(p=>[p.id,p]));
 const taskId=(p,t)=>p.id+'--'+t.id;
 const graph={objective:request.objective,tasks:plans.flatMap(p=>p.manifest.mission.tasks.map(t=>({
  id:taskId(p,t),tool:t.tool,input:t.input,
  dependsOn:p.dependsOn.flatMap(id=>byId.get(id).manifest.mission.tasks.map(d=>taskId(byId.get(id),d)))
 })))};
 validateGraph(graph);
 const manifest={schema:'eternyx-knowledge-mission-v1',scope,eventId:request.eventId,objective:request.objective,plans,graph,limits:{maxParallel:2,taskTimeoutMs:5000}};
 if(Buffer.byteLength(JSON.stringify(manifest))>65536)deny('KNOWLEDGE_MISSION_LIMIT');
 return manifest;
}
function resultFor(manifest,records,peakWorkers){
 const body={schema:'eternyx-knowledge-mission-result-v1',reviewHash:hash(manifest),graphHash:hash(manifest.graph),
  objectives:manifest.plans.map(p=>({id:p.id,interpretation:p.manifest.interpretation,provenance:p.manifest.provenance.map(r=>({taskId:p.id+'--'+r.taskId,sourceIds:r.sourceIds})),taskIds:p.manifest.mission.tasks.map(t=>p.id+'--'+t.id)})),
  tasks:records,peakWorkers,sourceAuthenticityVerified:false,externalActions:false,modelUsed:false};
 return {...body,resultHash:hash(body)};
}
export function verifyKnowledgeMissionResult(manifest,result){
 try{
  validateGraph(manifest.graph);
  if(!Array.isArray(result.tasks)||result.tasks.length!==manifest.graph.tasks.length||!Number.isInteger(result.peakWorkers)||result.peakWorkers<1||result.peakWorkers>Math.min(2,result.tasks.length))return false;
  if(!manifest.graph.tasks.every((task,i)=>{
   const r=result.tasks[i];return exact(r,['id','state','receipt','threadId','error'])&&r.id===task.id&&r.state==='verified'&&r.error===null&&Number.isSafeInteger(r.threadId)&&r.threadId>0&&verifyLocalReceipt(task,r.receipt);
  }))return false;
  return isDeepStrictEqual(resultFor(manifest,result.tasks,result.peakWorkers),result);
 }catch{return false;}
}
export function createKnowledgeMissionController({mode='locked',memoryStore,scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('KNOWLEDGE_MISSION_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(scopeLabel)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('INVALID_KNOWLEDGE_MISSION_CONFIG');
 const owner=structuredClone(scope),reviews=new Map();
 let last=-1,active=null,closed=false;
 function now(){if(closed)deny('KNOWLEDGE_MISSION_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('INVALID_CLOCK');last=t;return t;}
 function get(id){const t=now(),entry=reviews.get(id);if(!entry)deny('KNOWLEDGE_MISSION_DENIED');if(entry.record.state==='awaiting_review'&&t>=entry.record.expiresAt)entry.record.state='expired';return entry;}
 const view=entry=>structuredClone(entry.record);
 function prepare(request){
  const t=now(),input=structuredClone(request),manifest=compile(memoryStore,owner,input),reviewHash=hash(manifest);
  if(reviews.has(input.eventId)){const e=get(input.eventId);if(e.record.reviewHash!==reviewHash)deny('KNOWLEDGE_MISSION_EVENT_CONFLICT');return view(e);}
  if(reviews.size>=8)deny('KNOWLEDGE_MISSION_CAPACITY');
  const entry={input,session:null,record:{state:'awaiting_review',manifest,reviewHash,expiresAt:t+TTL,result:null,error:null}};
  reviews.set(input.eventId,entry);return view(entry);
 }
 function fresh(e){
  try{return isDeepStrictEqual(compile(memoryStore,owner,e.input),e.record.manifest);}catch{return false;}
 }
 async function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('INVALID_KNOWLEDGE_MISSION_APPROVAL');
  const e=get(req.eventId),r=e.record;
  if(r.state!=='awaiting_review')deny('KNOWLEDGE_MISSION_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('KNOWLEDGE_MISSION_APPROVAL_REQUIRED');
  if(active)deny('KNOWLEDGE_MISSION_BUSY');
  if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';return view(e);}
  const remaining=r.expiresAt-now();if(remaining<=0){r.state='expired';return view(e);}
  r.state='running';active=e;
  try{
   e.session=createGraphSession(r.manifest.graph,{context:{...owner,resource:'local-compute'},maxParallel:2,timeoutMs:5000,clock:now});
   e.session.approve(hash(r.manifest.graph),Math.min(60000,remaining));
   const result=await e.session.execute();
   if(r.state==='cancelled')return view(e);
   if(result.state!=='completed'){r.state='failed';r.error='KNOWLEDGE_GRAPH_FAILED';return view(e);}
   if(now()>=r.expiresAt){r.state='expired';return view(e);}
   if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';return view(e);}
   const verified=resultFor(r.manifest,result.tasks,result.peakWorkers);
   if(!verifyKnowledgeMissionResult(r.manifest,verified))deny('KNOWLEDGE_MISSION_VERIFICATION_FAILED');
   r.result=verified;r.state='completed';
  }catch{if(r.state!=='cancelled'){r.state='failed';r.error='KNOWLEDGE_MISSION_FAILED';}}
  finally{e.session=null;active=null;}
  return view(e);
 }
 function cancel(id){
  const e=get(id),r=e.record;
  if(!['awaiting_review','running'].includes(r.state))deny('KNOWLEDGE_MISSION_INACTIVE');
  if(r.state==='running')e.session.cancel();
  r.state='cancelled';return view(e);
 }
 function close(){
  if(active)deny('KNOWLEDGE_MISSION_BUSY');
  if(closed)return;
  for(const e of reviews.values())if(e.record.state==='awaiting_review')e.record.state='cancelled';
  closed=true;
 }
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),close});
}
