import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyDataflowResult} from './native-dataflow.mjs';
import {rankMemory} from './memory-retrieval.mjs';
import {resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';

const TTL=300000;
export const EXPERIENCE_CONSENT='RETAIN_VERIFIED_MISSION_EXPERIENCE';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&Object.values(v).every(label);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const schema='eternyx-verified-mission-experience-v1';
const titlePrefix='Verified mission ';
const entryMatches=(r,e)=>r&&same({kind:r.kind,title:r.title,body:r.body},e);

// Source is the trusted native durable journal, not a model or a memory
// note. Recompute both result envelopes and every native task receipt.
function project(source,scope,eventId,reviewHash,resultHash){
 if(!label(eventId)||!digest(reviewHash)||!digest(resultHash))deny('EXPERIENCE_SOURCE_INPUT');
 const r=source.inspect(eventId),m=r.manifest,v=r.result;
 if(r.state!=='completed'||r.eventId!==eventId||r.reviewHash!==reviewHash||!m||m.schema!=='eternyx-durable-dataflow-v1'||m.eventId!==eventId||!same(m.scope,scope)||hash(m)!==reviewHash||
 !v||v.schema!=='eternyx-durable-dataflow-result-v1'||v.reviewHash!==reviewHash||v.externalActions!==false||v.resultHash!==resultHash)deny('EXPERIENCE_SOURCE_DENIED');
 const body={schema:v.schema,reviewHash:v.reviewHash,dataflowResult:v.dataflowResult,externalActions:false};
 if(!same(v,{...body,resultHash:hash(body)})||!verifyDataflowResult(m.dataflow,v.dataflowResult,scope))deny('EXPERIENCE_SOURCE_DENIED');
 const tasks=v.dataflowResult.tasks.map(t=>({id:t.id,tool:t.task.tool,inputHash:t.receipt.inputHash,outputHash:t.receipt.outputHash}));
 const experience={schema,sourceEventId:eventId,sourceReviewHash:reviewHash,sourceResultHash:resultHash,
  objective:m.dataflow.plan.objective,taskCount:tasks.length,tools:[...new Set(tasks.map(t=>t.tool))].sort(),
  tasks,verifiedExecution:true,semanticObjectiveVerified:false,externalActions:false};
 // Compact provenance only: do not copy raw task inputs, outputs or model replies.
 const entry={kind:'procedure',title:titlePrefix+reviewHash,body:JSON.stringify(experience)};
 if(Buffer.byteLength(entry.body)>4096)deny('EXPERIENCE_MEMORY_LIMIT');
 const strategy={sourceEventId:eventId,sourceReviewHash:reviewHash,sourceResultHash:resultHash,
  historicalObjective:experience.objective,verifiedExecution:true,semanticObjectiveVerified:false,
  tasks:m.dataflow.plan.tasks.map(t=>t.kind==='literal'?{id:t.id,kind:t.kind,tool:t.tool,inputFields:Object.keys(t.input).sort()}:{id:t.id,kind:t.kind,tool:t.tool,refs:structuredClone(t.refs)})};
 return {experience,entry,strategy};
}

export function createMissionExperience({mode='locked',scope,source,memoryStore,clock=Date.now}={}){
 if(mode!=='offline-review')deny('EXPERIENCE_LOCKED');
 if(!scopeOK(scope)||typeof source?.inspect!=='function'||typeof memoryStore?.scope!=='function'||typeof clock!=='function')deny('EXPERIENCE_CONFIG');
 const owner=structuredClone(scope),memory=memoryStore.scope(owner);
 if(typeof memory.saveUnique!=='function')deny('EXPERIENCE_CONFIG');
 let review=null,last=-1,closed=false;
 function now(){if(closed)deny('EXPERIENCE_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('EXPERIENCE_CLOCK');last=t;return t;}
 function refresh(){const t=now();if(review?.state==='awaiting_review'&&t>=review.manifest.expiresAt)review.state='expired';return t;}
 const view=()=>structuredClone(review);
 function prepare(q){
  refresh();
  if(review)deny('EXPERIENCE_CAPACITY');
  if(!exact(q,['eventId','sourceReviewHash','sourceResultHash','consent'])||q.consent!==EXPERIENCE_CONSENT)deny('EXPERIENCE_CONSENT');
  const projection=project(source,owner,q.eventId,q.sourceReviewHash,q.sourceResultHash),createdAt=now();
  const manifest={schema:'eternyx-experience-retention-v1',scope:owner,projection,createdAt,expiresAt:createdAt+TTL,consent:EXPERIENCE_CONSENT};
  review={state:'awaiting_review',manifest,reviewHash:hash(manifest),result:null};return view();
 }
 function retain(q){
  refresh();if(review?.state!=='awaiting_review')deny('EXPERIENCE_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==review.reviewHash||q.confirmation!=='RETAIN '+review.reviewHash||hash(review.manifest)!==review.reviewHash)deny('EXPERIENCE_APPROVAL');
  review.state='failed';
  const e=review.manifest.projection.experience,p=project(source,owner,e.sourceEventId,e.sourceReviewHash,e.sourceResultHash);
  if(!same(p,review.manifest.projection))deny('EXPERIENCE_SOURCE_CHANGED');
  if(now()>=review.manifest.expiresAt){review.state='expired';deny('EXPERIENCE_EXPIRED');}
  const record=memory.saveUnique(p.entry);
  if(!entryMatches(record,p.entry))deny('EXPERIENCE_MEMORY_RESULT');
  const body={schema:'eternyx-experience-retention-receipt-v1',reviewHash:review.reviewHash,ref:{id:record.id,revision:record.revision},entryHash:hash(p.entry),sourceResultHash:e.sourceResultHash,executionAuthorized:false};
  review.result={...body,resultHash:hash(body)};review.state='completed';return view();
 }
 // Every retrieval revalidates the exact stored projection against its
 // source journal. Generic notes with forged provenance are not trusted.
 function verifyEntry(r){
  try{
   if(r.kind!=='procedure'||!r.title.startsWith(titlePrefix))return null;
   const e=JSON.parse(r.body);
   if(e.schema!==schema)return null;
   const p=project(source,owner,e.sourceEventId,e.sourceReviewHash,e.sourceResultHash);
   if(!entryMatches(r,p.entry))return null;
   return {ref:{id:r.id,revision:r.revision},experience:p.experience,strategy:p.strategy};
  }catch{return null;}
 }
 function search(query,limit=5){
  now();
  if(!Number.isSafeInteger(limit)||limit<1||limit>20)deny('EXPERIENCE_QUERY');
  // Filter first so ordinary notes cannot displace verified experiences
  // from the ranking's bounded result window.
  const verified=new Map();
  for(const r of memory.list()){const v=verifyEntry(r);if(v)verified.set(r.id,{record:r,value:v});}
  return rankMemory({list:()=>[...verified.values()].map(x=>x.record)},query,limit).map(x=>({...verified.get(x.record.id).value,score:x.score,matchedTerms:x.matchedTerms}));
 }
 function selectedContext(refs,consent){
  now();
  const records=JSON.parse(resolveSelectedMemory(memory,refs,consent));
  for(const r of records)if(!verifyEntry(r))deny('EXPERIENCE_CONTEXT_UNVERIFIED');
  // Reuse the existing 1–3 reference, exact revision and 4096-byte bound.
  // No model contact or implicit injection.
  return {context:JSON.stringify(records),consent:CONTEXT_CONSENT,sourceRevalidated:true,executionAuthorized:false};
 }
 // Derive reusable graph structure from revalidated sources. Historical
 // objective text is included for relevance; no literal input/output payloads.
 function selectedStrategyContext(refs,consent){
  now();
  const records=JSON.parse(resolveSelectedMemory(memory,refs,consent));
  const strategies=[],sources=new Set();
  for(const r of records){
   const v=verifyEntry(r);
   if(!v)deny('EXPERIENCE_CONTEXT_UNVERIFIED');
   if(sources.has(v.strategy.sourceResultHash))deny('EXPERIENCE_DUPLICATE_SOURCE');
   sources.add(v.strategy.sourceResultHash);
   strategies.push({ref:v.ref,...v.strategy});
  }
  const context=JSON.stringify(strategies);
  if(Buffer.byteLength(context)>4096)deny('EXPERIENCE_CONTEXT_LIMIT');
  return {context,sourceRevalidated:true,executionAuthorized:false};
 }
 function cancel(){refresh();if(review?.state!=='awaiting_review')deny('EXPERIENCE_INACTIVE');review.state='cancelled';return view();}
 function close(){closed=true;review=null;}
 return Object.freeze({scope:Object.freeze({...owner}),prepare,retain,search,selectedContext,selectedStrategyContext,cancel,inspect:()=>{refresh();return view();},close});
}
