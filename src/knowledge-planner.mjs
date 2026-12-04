import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';
import {rankMemory} from './memory-retrieval.mjs';
import {createMissionRuntime,validateMission,verifyLocalReceipt} from './core.mjs';
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const deny=code=>{throw Error(code);};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const TTL=300000;
const goals=['numeric_summary','column_totals','text_profile','literal_search'];
const safeText=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v)<=max;
function typed(r,keys,type){
 if(r.kind!=='knowledge')deny('KNOWLEDGE_KIND_REQUIRED');
 let v;try{v=JSON.parse(r.body);}catch{deny('INVALID_STRUCTURED_KNOWLEDGE');}
 if(!exact(v,keys)||v.type!==type)deny('INVALID_STRUCTURED_KNOWLEDGE');
 // Require a canonical JSON encoding to rule out duplicate keys and lossy
 // number parsing. Whitespace/key-order variations are permitted only via
 // the explicit compact JSON serialization of the parsed object.
 if(JSON.stringify(v)!==r.body)deny('NONCANONICAL_STRUCTURED_KNOWLEDGE');
 return v;
}
function build(goal,query,records){
 const sources=records.map(r=>({id:r.id,revision:r.revision,kind:r.kind,title:r.title,contentHash:hash(r)}));
 let tasks,interpretation;
 const provenance=[];
 if(goal==='numeric_summary'){
  const series=records.map(r=>typed(r,['type','unit','values'],'integer-series'));
  if(!series.every(s=>label(s.unit)&&s.unit===series[0].unit&&Array.isArray(s.values)&&s.values.length>0))deny('INCOMPATIBLE_KNOWLEDGE_UNITS');
  tasks=[{id:'summary',tool:'math.summary',input:{values:series.flatMap(s=>s.values)}}];
  interpretation={unit:series[0].unit,sourceOverlapVerified:false};
  provenance.push({taskId:'summary',sourceIds:sources.map(s=>s.id)});
 }else if(goal==='column_totals'){
  const tables=records.map(r=>typed(r,['type','columns','rows'],'integer-table'));
  const columns=tables[0].columns;
  if(!Array.isArray(columns)||columns.length<1||columns.length>20||!columns.every(label)||new Set(columns).size!==columns.length||
   !tables.every(t=>isDeepStrictEqual(t.columns,columns)&&Array.isArray(t.rows)&&t.rows.length>0&&t.rows.every(r=>Array.isArray(r)&&r.length===columns.length)))deny('INCOMPATIBLE_KNOWLEDGE_COLUMNS');
  tasks=[{id:'columns',tool:'data.columnTotals',input:{rows:tables.flatMap(t=>t.rows)}}];
  interpretation={columns,sourceOverlapVerified:false};
  provenance.push({taskId:'columns',sourceIds:sources.map(s=>s.id)});
 }else{
  tasks=records.map((r,i)=>({id:'source-'+(i+1),tool:goal==='text_profile'?'text.stats':'text.find',input:goal==='text_profile'?{text:r.body}:{text:r.body,query}}));
  for(let i=0;i<tasks.length;i++)provenance.push({taskId:tasks[i].id,sourceIds:[records[i].id]});
  interpretation={literalOnly:true,query};
 }
 const mission={objective:'Native knowledge analysis: '+goal,tasks};
 validateMission(mission);
 return {sources,interpretation,provenance,mission};
}
export function createKnowledgePlanner({mode='locked',memoryStore,scope,clock=Date.now,maxReviews=8}={}){
 if(mode!=='offline-review')deny('KNOWLEDGE_PLANNER_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function'||!Number.isSafeInteger(maxReviews)||maxReviews<1||maxReviews>16)deny('INVALID_KNOWLEDGE_PLANNER');
 const owner=structuredClone(scope),memory=memoryStore.scope(owner),reviews=new Map();
 let last=-1,closed=false;
 function now(){if(closed)deny('KNOWLEDGE_PLANNER_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('INVALID_CLOCK');last=t;return t;}
 function get(eventId){const r=reviews.get(eventId);if(!r)deny('KNOWLEDGE_REVIEW_DENIED');const t=now();if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';return r;}
 function suggest({query,consent,limit=5}={}){
  now();if(consent!=='SEARCH_LOCAL_MEMORY_FOR_REVIEW')deny('KNOWLEDGE_SEARCH_CONSENT_REQUIRED');
  return {matches:rankMemory(memory,query,limit).map(({record,score,matchedTerms})=>({id:record.id,revision:record.revision,kind:record.kind,title:record.title,score,matchedTerms})),selected:false,executed:false};
 }
 function prepare(req){
  if(!exact(req,['eventId','goal','refs','query','consent'])||!label(req.eventId)||!goals.includes(req.goal)||
   (req.goal==='literal_search'?!safeText(req.query,256):req.query!==null))deny('INVALID_KNOWLEDGE_REQUEST');
  const t=now(),refs=structuredClone(req.refs),records=JSON.parse(resolveSelectedMemory(memory,refs,req.consent)),plan=build(req.goal,req.query,records);
  const manifest={schema:'eternyx-knowledge-review-v1',scope:owner,eventId:req.eventId,goal:req.goal,query:req.query,refs,...plan};
  const reviewHash=hash(manifest);
  if(reviews.has(req.eventId)){const existing=get(req.eventId);if(existing.reviewHash!==reviewHash)deny('KNOWLEDGE_EVENT_CONFLICT');return structuredClone(existing);}
  if(reviews.size>=maxReviews)deny('KNOWLEDGE_REVIEW_CAPACITY');
  const r={state:'awaiting_review',manifest,reviewHash,expiresAt:t+TTL,result:null};reviews.set(req.eventId,r);return structuredClone(r);
 }
 function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('INVALID_KNOWLEDGE_APPROVAL');
  const r=get(req.eventId);
  if(r.state!=='awaiting_review')deny('KNOWLEDGE_REVIEW_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('KNOWLEDGE_APPROVAL_REQUIRED');
  // Exact snapshot revalidation. A stale or removed record cannot authorize
  // even the old, already-reviewed snapshot.
  let plan;
  try{plan=build(r.manifest.goal,r.manifest.query,JSON.parse(resolveSelectedMemory(memory,r.manifest.refs,CONTEXT_CONSENT)));}
  catch{r.state='invalidated';deny('KNOWLEDGE_STALE');}
  if(!isDeepStrictEqual(plan,{sources:r.manifest.sources,interpretation:r.manifest.interpretation,provenance:r.manifest.provenance,mission:r.manifest.mission})){r.state='invalidated';deny('KNOWLEDGE_STALE');}
  if(now()>=r.expiresAt){r.state='expired';deny('KNOWLEDGE_REVIEW_INACTIVE');}
  r.state='running';
  try{
   const context={...owner,resource:'local-compute'},runtime=createMissionRuntime({clock:now});
   const grant=runtime.approve(context,plan.mission,Math.min(60000,r.expiresAt-last));
   const execution=runtime.execute(context,grant.grantId,plan.mission);
   if(execution.receipts.length!==plan.mission.tasks.length||!plan.mission.tasks.every((task,i)=>verifyLocalReceipt(task,execution.receipts[i])))deny('KNOWLEDGE_RECEIPT_DENIED');
   const body={schema:'eternyx-knowledge-result-v1',reviewHash:r.reviewHash,interpretation:plan.interpretation,provenance:plan.provenance,receipts:execution.receipts,sourceAuthenticityVerified:false,modelUsed:false,externalActions:false};
   r.result={...body,resultHash:hash(body)};r.state='completed';
  }catch{r.state='failed';deny('KNOWLEDGE_EXECUTION_FAILED');}
  return structuredClone(r);
 }
 function cancel(eventId){const r=get(eventId);if(r.state!=='awaiting_review')deny('KNOWLEDGE_REVIEW_INACTIVE');r.state='cancelled';return structuredClone(r);}
 function close(){if(closed)return;for(const r of reviews.values())if(r.state==='awaiting_review')r.state='cancelled';closed=true;}
 return Object.freeze({suggest,prepare,execute,cancel,inspect:eventId=>structuredClone(get(eventId)),close});
}
export function verifyKnowledgeResult(manifest,result){
 try{
  validateMission(manifest.mission);
  if(!Array.isArray(result.receipts)||result.receipts.length!==manifest.mission.tasks.length||!manifest.mission.tasks.every((task,i)=>verifyLocalReceipt(task,result.receipts[i])))return false;
  const body={schema:'eternyx-knowledge-result-v1',reviewHash:hash(manifest),interpretation:manifest.interpretation,provenance:manifest.provenance,receipts:result.receipts,sourceAuthenticityVerified:false,modelUsed:false,externalActions:false};
  return isDeepStrictEqual({...body,resultHash:hash(body)},result);
 }catch{return false;}
}
