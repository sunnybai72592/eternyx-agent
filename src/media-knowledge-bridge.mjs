import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyMediaRequirements} from './media-requirements.mjs';
import {encodeContext,resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';
import {synthesizeKnowledge} from './knowledge-synthesis.mjs';
export const MEDIA_KNOWLEDGE_CONSENT='RETAIN_VERIFIED_MEDIA_REQUIREMENT_CLAIMS';
const TTL=300000;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const dummy='00000000-0000-0000-0000-000000000000';
function claimFor(namespace,kind,definition){
 return {subject:hash({namespace,kind,definition}),predicate:'measured-requirement',object:'satisfied'};
}
// A subject identifies a declared measurement rule and namespace, not a real
// world entity. The caller must use the same namespace only for comparable roles.
export function projectMediaKnowledge({namespace,record,inputs,scope,expectedSourceReviewHash}={}){
 if(!label(namespace)||!scopeOK(scope)||!exact(record,['state','manifest','reviewHash','result'])||record.state!=='completed'||record.reviewHash!==expectedSourceReviewHash||
 !verifyMediaRequirements({manifest:record.manifest,result:record.result,inputs,scope,expectedReviewHash:expectedSourceReviewHash}))deny('MEDIA_KNOWLEDGE_SOURCE_DENIED');
 const m=record.manifest,r=record.result,by=new Map(m.checks.map(c=>[c.id,c]));
 const items=[
  ...m.checks.map(c=>({kind:'check',id:c.id,definition:c,state:r.checks.find(x=>x.id===c.id).state})),
  ...m.groups.map(g=>({kind:'group',id:g.id,definition:{...g,checks:g.checkIds.map(id=>by.get(id))},state:r.groups.find(x=>x.id===g.id).state}))
 ].map(({kind,id,definition,state})=>({kind,id,query:claimFor(namespace,kind,definition),state}));
 const claims=items.filter(x=>x.state!=='unknown').map(x=>({...x.query,polarity:x.state==='pass'?'supports':'opposes'}));
 // Same exact source byte set gets same declared origin, even with new event IDs,
 // order, namespace or rules. Overlapping but nonidentical sets are not independent.
 const origin=hash([...new Set(m.sources.map(s=>s.contentHash))].sort(cmp));
 const entry=claims.length?{kind:'knowledge',title:'Media '+record.reviewHash+' '+r.resultHash,body:JSON.stringify({type:'signed-claims-v1',origin,claims})}:null;
 if(entry){
  // Ensure a single stored entry fits the existing contextual retrieval budget.
  encodeContext([{id:dummy,revision:1,...entry}]);
 }
 return {schema:'eternyx-media-knowledge-projection-v1',namespace,sourceEventId:m.eventId,sourceReviewHash:record.reviewHash,sourceResultHash:r.resultHash,sourceContentHashes:m.sources.map(s=>s.contentHash),declaredOrigin:origin,items,asserted:claims.length,unknown:items.length-claims.length,entry,sourceAuthenticityVerified:false,truthEstablished:false,externalActions:false};
}
function manifestFor(owner,eventId,projection,createdAt){
 return {schema:'eternyx-media-knowledge-review-v1',scope:owner,eventId,projection,retentionConsent:MEDIA_KNOWLEDGE_CONSENT,createdAt,expiresAt:createdAt+TTL};
}
function receiptFor(m,record){
 const body={schema:'eternyx-media-knowledge-receipt-v1',reviewHash:hash(m),sourceReviewHash:m.projection.sourceReviewHash,sourceResultHash:m.projection.sourceResultHash,ref:{id:record.id,revision:record.revision},entryHash:hash(m.projection.entry),externalActions:false};
 return {...body,resultHash:hash(body)};
}
function entryMatches(r,entry){return r&&uuid(r.id)&&Number.isSafeInteger(r.revision)&&r.revision>=1&&same({kind:r.kind,title:r.title,body:r.body},entry);}
export function verifyMediaKnowledgeReceipt({manifest,receipt,record,inputs,scope,expectedReviewHash,expectedSourceReviewHash,memoryRecord}={}){
 try{
  if(!scopeOK(scope)||!digest(expectedReviewHash)||hash(manifest)!==expectedReviewHash||!label(manifest.eventId)||!Number.isSafeInteger(manifest.createdAt)||manifest.createdAt<0||manifest.createdAt>Number.MAX_SAFE_INTEGER-TTL)return false;
  const projection=projectMediaKnowledge({namespace:manifest.projection.namespace,record,inputs,scope,expectedSourceReviewHash});
  return !!projection.entry&&same(manifest,manifestFor(scope,manifest.eventId,projection,manifest.createdAt))&&entryMatches(memoryRecord,projection.entry)&&same(receipt,receiptFor(manifest,memoryRecord));
 }catch{return false;}
}
// Reuse existing retrieval and contradiction-aware synthesis. Only exact
// projected queries are allowed; raw caller-supplied records never enter memory.
export function synthesizeMediaKnowledge({mode='locked',scope,memoryStore,refs,queries,consent}={}){
 if(mode!=='offline-review'||!scopeOK(scope)||!memoryStore||typeof memoryStore.scope!=='function')deny('MEDIA_KNOWLEDGE_LOCKED');
 const records=JSON.parse(resolveSelectedMemory(memoryStore.scope(scope),refs,consent));
 return synthesizeKnowledge(records,queries);
}
export function createMediaKnowledgeBridge({mode='locked',scope,memoryStore,clock=Date.now}={}){
 if(mode!=='offline-review')deny('MEDIA_KNOWLEDGE_LOCKED');
 if(!scopeOK(scope)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('MEDIA_KNOWLEDGE_CONFIG');
 const owner=structuredClone(scope),memory=memoryStore.scope(owner);
 if(typeof memory.saveUnique!=='function')deny('MEDIA_KNOWLEDGE_CONFIG');
 let r=null,source=null,last=-1,closed=false;
 function now(){if(closed)deny('MEDIA_KNOWLEDGE_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('MEDIA_KNOWLEDGE_CLOCK');last=t;return t;}
 function refresh(){const t=now();if(r?.state==='awaiting_review'&&t>=r.manifest.expiresAt){r.state='expired';source=null;}return t;}
 const view=()=>structuredClone(r);
 function prepare(q){
  refresh();if(r)deny('MEDIA_KNOWLEDGE_CAPACITY');
  if(!exact(q,['eventId','namespace','record','inputs','expectedSourceReviewHash','consent'])||!label(q.eventId)||q.consent!==MEDIA_KNOWLEDGE_CONSENT)deny('MEDIA_KNOWLEDGE_REQUEST');
  const projection=projectMediaKnowledge({...q,scope:owner});
  const manifest=manifestFor(owner,q.eventId,projection,now());
  source=projection.entry?structuredClone({record:q.record,inputs:q.inputs,expectedSourceReviewHash:q.expectedSourceReviewHash}):null;
  r={manifest,reviewHash:hash(manifest),state:projection.entry?'awaiting_review':'no_assertions',result:null};return view();
 }
 function execute(q){
  refresh();if(r?.state!=='awaiting_review')deny('MEDIA_KNOWLEDGE_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==r.reviewHash||q.confirmation!=='RETAIN '+r.reviewHash)deny('MEDIA_KNOWLEDGE_APPROVAL');
  r.state='failed';
  try{
   const projection=projectMediaKnowledge({...source,namespace:r.manifest.projection.namespace,scope:owner});
   if(!same(projection,r.manifest.projection))deny('MEDIA_KNOWLEDGE_CHANGED');
   if(now()>=r.manifest.expiresAt){r.state='expired';deny('MEDIA_KNOWLEDGE_EXPIRED');}
   const stored=memory.saveUnique(projection.entry);
   if(!entryMatches(stored,projection.entry))deny('MEDIA_KNOWLEDGE_STORE_RESULT');
   r.result=receiptFor(r.manifest,stored);r.state='completed';return view();
  }finally{source=null;}
 }
 function assess(){
  refresh();if(r?.state!=='completed')deny('MEDIA_KNOWLEDGE_INACTIVE');
  let status='stale_or_unavailable';
  try{const stored=memory.get(r.result.ref.id);if(stored?.revision===r.result.ref.revision&&entryMatches(stored,r.manifest.projection.entry)&&same(r.result,receiptFor(r.manifest,stored)))status='matches_retained_claims';}catch{}
  return {eventId:r.manifest.eventId,ref:structuredClone(r.result.ref),memoryStatus:status,sourceFreshness:'not_checked',truthEstablished:false,executionAuthorized:false};
 }
 function cancel(){refresh();if(r?.state!=='awaiting_review')deny('MEDIA_KNOWLEDGE_INACTIVE');r.state='cancelled';source=null;return view();}
 function close(){closed=true;r=null;source=null;}
 return Object.freeze({prepare,execute,assess,cancel,inspect:()=>{refresh();return view();},close});
}
