import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {resolveSelectedMemory,CONTEXT_CONSENT,encodeContext} from './contextual-memory.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const token=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const tripleKeys=['subject','predicate','object'];
const triple=v=>exact(v,tripleKeys)&&tripleKeys.every(k=>token(v[k]));
const key=v=>JSON.stringify(tripleKeys.map(k=>v[k]));
function normalizeQueries(input){
 if(!Array.isArray(input)||input.length<1||input.length>16||!Array.from(input).every(triple))deny('SYNTHESIS_INVALID_QUERY');
 const result=input.map(q=>({subject:q.subject,predicate:q.predicate,object:q.object})).sort((a,b)=>cmp(key(a),key(b)));
 if(new Set(result.map(key)).size!==result.length)deny('SYNTHESIS_DUPLICATE_QUERY');
 return result;
}
function normalizeSources(records){
 // Reuse the existing contextual memory envelope and aggregate size guard.
 encodeContext(records);
 return [...records].sort((a,b)=>cmp(a.id,b.id)).map(r=>{
  if(r.kind!=='knowledge')deny('SYNTHESIS_KNOWLEDGE_REQUIRED');
  let body;try{body=JSON.parse(r.body);}catch{deny('SYNTHESIS_INVALID_SOURCE');}
  if(!exact(body,['type','origin','claims'])||body.type!=='signed-claims-v1'||!token(body.origin)||!Array.isArray(body.claims)||body.claims.length<1||body.claims.length>24||JSON.stringify(body)!==r.body)deny('SYNTHESIS_INVALID_SOURCE');
  const seen=new Set();
  for(const c of body.claims){
   if(!exact(c,[...tripleKeys,'polarity'])||!tripleKeys.every(k=>token(c[k]))||!['supports','opposes'].includes(c.polarity))deny('SYNTHESIS_INVALID_CLAIM');
   const k=key(c)+':'+c.polarity;if(seen.has(k))deny('SYNTHESIS_DUPLICATE_CLAIM');seen.add(k);
  }
  return {id:r.id,revision:r.revision,title:r.title,contentHash:hash(r),origin:body.origin,claims:body.claims};
 });
}
export function synthesizeKnowledge(records,queries){
 const questions=normalizeQueries(queries),sources=normalizeSources(records);
 const findings=questions.map(q=>{
  const support=[],opposition=[];
  for(const source of sources){
   for(const c of source.claims){
    if(key(c)!==key(q))continue;
    const evidence={sourceId:source.id,revision:source.revision,contentHash:source.contentHash,declaredOrigin:source.origin};
    (c.polarity==='supports'?support:opposition).push(evidence);
   }
  }
  const supportOrigins=[...new Set(support.map(e=>e.declaredOrigin))].sort(cmp);
  const oppositionOrigins=[...new Set(opposition.map(e=>e.declaredOrigin))].sort(cmp);
  const sharedOrigins=supportOrigins.filter(o=>oppositionOrigins.includes(o));
  const state=support.length?(opposition.length?'conflicting_evidence':'support_only'):(opposition.length?'opposition_only':'unknown');
  return {claim:q,state,support,opposition,declaredOriginCounts:{support:supportOrigins.length,opposition:oppositionOrigins.length},sharedOrigins,sourceIndependenceVerified:false,truthEstablished:false};
 });
 return {schema:'eternyx-knowledge-synthesis-v1',sources:sources.map(({claims,...s})=>s),findings,policy:'explicit_exact_claims_only',sourceAuthenticityVerified:false,modelUsed:false,externalActions:false};
}
export function createKnowledgeSynthesis({mode='locked',scope,memoryStore,clock=Date.now}={}){
 if(mode!=='offline-review')deny('SYNTHESIS_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(token)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('SYNTHESIS_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},memory=memoryStore.scope(owner),reviews=new Map();
 let last=-1;
 function now(){const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-300000)deny('SYNTHESIS_INVALID_CLOCK');last=t;return t;}
 const view=r=>structuredClone(r);
 function get(eventId){const r=reviews.get(eventId);if(!r)deny('SYNTHESIS_UNKNOWN_REVIEW');const t=now();if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';return r;}
 function prepare(req){
  if(!exact(req,['eventId','refs','queries','consent'])||!token(req.eventId))deny('SYNTHESIS_INVALID_REQUEST');
  const t=now(),records=JSON.parse(resolveSelectedMemory(memory,req.refs,req.consent)).sort((a,b)=>cmp(a.id,b.id));
  const queries=normalizeQueries(req.queries),sources=normalizeSources(records);
  const refs=records.map(({id,revision})=>({id,revision}));
  const manifest={schema:'eternyx-synthesis-review-v1',scope:owner,eventId:req.eventId,refs,queries,sources:sources.map(({claims,...s})=>s),externalActions:false};
  const reviewHash=hash(manifest);
  if(reviews.has(req.eventId)){const r=get(req.eventId);if(r.reviewHash!==reviewHash)deny('SYNTHESIS_EVENT_CONFLICT');return view(r);}
  if(reviews.size>=16)deny('SYNTHESIS_CAPACITY');
  const r={manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};reviews.set(req.eventId,r);return view(r);
 }
 function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('SYNTHESIS_INVALID_APPROVAL');
  const r=get(req.eventId);if(r.state!=='awaiting_review')deny('SYNTHESIS_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('SYNTHESIS_APPROVAL_REQUIRED');
  let records,report;
  try{
   records=JSON.parse(resolveSelectedMemory(memory,r.manifest.refs,CONTEXT_CONSENT));
   report=synthesizeKnowledge(records,r.manifest.queries);
   if(!isDeepStrictEqual(report.sources,r.manifest.sources))deny('SYNTHESIS_STALE');
  }catch{r.state='invalidated';deny('SYNTHESIS_STALE');}
  if(now()>=r.expiresAt){r.state='expired';deny('SYNTHESIS_INACTIVE');}
  const body={schema:'eternyx-synthesis-receipt-v1',reviewHash:r.reviewHash,report};
  r.result={...body,resultHash:hash(body)};r.state='completed';return view(r);
 }
 function cancel(eventId){const r=get(eventId);if(r.state!=='awaiting_review')deny('SYNTHESIS_INACTIVE');r.state='cancelled';return view(r);}
 function verifyReceipt(eventId,receipt){
  const r=get(eventId);if(r.state!=='completed')return false;
  try{
   const records=JSON.parse(resolveSelectedMemory(memory,r.manifest.refs,CONTEXT_CONSENT)),report=synthesizeKnowledge(records,r.manifest.queries);
   if(!isDeepStrictEqual(report.sources,r.manifest.sources))return false;
   const body={schema:'eternyx-synthesis-receipt-v1',reviewHash:r.reviewHash,report};
   return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});
  }catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),verifyReceipt});
}
