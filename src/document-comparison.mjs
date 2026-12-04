import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {createLocalFileRuntime} from './local-file-runtime.mjs';
import {createGraphSession} from './graph.mjs';
import {verifyLocalReceipt} from './core.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const queryOK=v=>typeof v==='string'&&v.length>=1&&v.length<=128&&v.isWellFormed()&&!v.includes('\0');
function validSource(s,scope){
 if(!exact(s,['manifest','receipt']))return false;
 const m=s.manifest,r=s.receipt;
 if(!exact(m,['schema','scope','eventId','file','operation','bytes','sha256'])||m.schema!=='eternyx-file-review-v1'||!equal(m.scope,scope)||!label(m.eventId)||!filename(m.file)||m.operation!=='read-utf8')return false;
 if(!exact(r,['schema','reviewHash','content','bytes','sha256','readOnly','networkUsed','resultHash'])||typeof r.content!=='string'||r.content.length>4096||!r.content.isWellFormed()||r.content.includes('\0'))return false;
 const bytes=Buffer.byteLength(r.content),digest=sha(r.content);
 const body={schema:'eternyx-file-receipt-v1',reviewHash:hash(m),content:r.content,bytes,sha256:digest,readOnly:true,networkUsed:false};
 return bytes<=4096&&m.bytes===bytes&&m.sha256===digest&&equal(r,{...body,resultHash:hash(body)});
}
function graphFor(sources,query){
 return {objective:'Compare reviewed document statistics and literal occurrences',tasks:sources.flatMap((s,i)=>[
  {id:'stats-'+i,tool:'text.stats',input:{text:s.receipt.content},dependsOn:[]},
  {id:'count-'+i,tool:'text.find',input:{text:s.receipt.content,query},dependsOn:[]}
 ])};
}
function manifestOK(m,scope){
 return exact(m,['schema','scope','eventId','query','sources','graph','timeoutMs'])&&m.schema==='eternyx-document-comparison-v1'&&scopeOK(scope)&&equal(m.scope,scope)&&label(m.eventId)&&queryOK(m.query)&&Array.isArray(m.sources)&&m.sources.length>=2&&m.sources.length<=4&&Array.from(m.sources).every(s=>validSource(s,scope))&&new Set(m.sources.map(s=>s.manifest.file)).size===m.sources.length&&equal(m.graph,graphFor(m.sources,m.query))&&int(m.timeoutMs,1,30000);
}
function aggregate(m,receipts){
 if(!Array.isArray(receipts)||receipts.length!==m.graph.tasks.length)deny('COMPARISON_EVIDENCE_DENIED');
 for(let i=0;i<receipts.length;i++){
  const {dependsOn,...task}=m.graph.tasks[i];
  if(!verifyLocalReceipt(task,receipts[i]))deny('COMPARISON_EVIDENCE_DENIED');
 }
 const documents=m.sources.map((s,i)=>({file:s.manifest.file,sha256:s.manifest.sha256,bytes:s.manifest.bytes,...receipts[2*i].output,occurrences:receipts[2*i+1].output.count}));
 const total=documents.reduce((a,d)=>({bytes:a.bytes+d.bytes,characters:a.characters+d.characters,words:a.words+d.words,lines:a.lines+d.lines,occurrences:a.occurrences+d.occurrences}),{bytes:0,characters:0,words:0,lines:0,occurrences:0});
 const highest=Math.max(...documents.map(d=>d.occurrences));
 return {documents,total,withMatches:documents.filter(d=>d.occurrences>0).map(d=>d.file),withoutMatches:documents.filter(d=>d.occurrences===0).map(d=>d.file),highestOccurrenceFiles:documents.filter(d=>d.occurrences===highest).map(d=>d.file),distinctContentHashes:new Set(documents.map(d=>d.sha256)).size};
}
export function verifyDocumentComparison(manifest,result,scope){
 try{
  if(!manifestOK(manifest,scope)||!exact(result,['schema','reviewHash','receipts','comparison','resultHash'])||result.schema!=='eternyx-document-comparison-result-v1'||result.reviewHash!==hash(manifest))return false;
  const comparison=aggregate(manifest,result.receipts);
  const body={schema:result.schema,reviewHash:result.reviewHash,receipts:result.receipts,comparison};
  return equal(result,{...body,resultHash:hash(body)});
 }catch{return false;}
}
// Fixed parallel analysis, not general semantic reasoning or external execution.
export function createDocumentComparison({mode='locked',root,scope,allowedFiles=[],clock=Date.now,timeoutMs=5000,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('COMPARISON_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!int(timeoutMs,1,30000)||!int(maxRuns,1,16))deny('COMPARISON_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},reader=createLocalFileRuntime({mode,root,scope:owner,allowedFiles,clock,maxBytes:4096,maxRuns:32});
 const runs=new Map(),events=new Map();let active=false,closed=false,last=-1;
 function check(c){if(closed)deny('COMPARISON_CLOSED');if(!equal(c,owner))deny('COMPARISON_SCOPE_DENIED');}
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 const view=r=>structuredClone(r.record);
 function get(c,id){check(c);const r=runs.get(id);if(!r)deny('COMPARISON_RUN_DENIED');if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt){r.session.cancel();r.record.state='expired';}return r;}
 function prepare(c,q){
  check(c);
  if(!exact(q,['eventId','readIds','query'])||!label(q.eventId)||!queryOK(q.query)||!Array.isArray(q.readIds)||q.readIds.length<2||q.readIds.length>4||new Set(q.readIds).size!==q.readIds.length)deny('COMPARISON_INVALID_REQUEST');
  const sources=Array.from(q.readIds,id=>{
   const r=reader.inspect(id);
   if(r.state!=='completed'||!reader.verifyReceipt(r.id,r.result))deny('COMPARISON_SOURCE_REQUIRED');
   return {manifest:r.manifest,receipt:r.result};
  }).sort((a,b)=>a.manifest.file<b.manifest.file?-1:a.manifest.file>b.manifest.file?1:0);
  const manifest={schema:'eternyx-document-comparison-v1',scope:owner,eventId:q.eventId,query:q.query,sources,graph:graphFor(sources,q.query),timeoutMs};
  if(!manifestOK(manifest,owner))deny('COMPARISON_SOURCE_DENIED');
  const reviewHash=hash(manifest);
  if(events.has(q.eventId)){const r=get(c,events.get(q.eventId));if(r.record.reviewHash!==reviewHash)deny('COMPARISON_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('COMPARISON_CAPACITY');
  const t=now(),session=createGraphSession(manifest.graph,{context:{...owner,resource:'local-compute'},maxParallel:2,timeoutMs,clock});
  const record={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null,error:null};
  runs.set(record.id,{record,session});events.set(q.eventId,record.id);return structuredClone(record);
 }
 async function execute(c,q){
  if(!exact(q,['id','reviewHash','confirmation']))deny('COMPARISON_INVALID_APPROVAL');
  const r=get(c,q.id),v=r.record;
  if(v.state!=='awaiting_review')deny('COMPARISON_RUN_INACTIVE');
  if(q.reviewHash!==v.reviewHash||q.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('COMPARISON_APPROVAL_REQUIRED');
  if(active)deny('COMPARISON_BUSY');
  active=true;v.state='running';
  try{
   const remaining=v.expiresAt-now();if(remaining<=0)deny('COMPARISON_EXPIRED');
   r.session.approve(r.session.snapshot().reviewHash,remaining);
   const done=await r.session.execute();
   if(v.state==='cancelling'){v.state='cancelled';return view(r);}
   if(done.state!=='completed'||!done.tasks.every(t=>t.state==='verified')||now()>=v.expiresAt)deny('COMPARISON_EXECUTION_FAILED');
   const receipts=done.tasks.map(t=>t.receipt),comparison=aggregate(v.manifest,receipts);
   const body={schema:'eternyx-document-comparison-result-v1',reviewHash:v.reviewHash,receipts,comparison};
   const result={...body,resultHash:hash(body)};
   if(!verifyDocumentComparison(v.manifest,result,owner))deny('COMPARISON_EVIDENCE_DENIED');
   v.result=result;v.state='completed';
  }catch{v.state=v.state==='cancelling'?'cancelled':'failed';v.error=v.state==='failed'?'COMPARISON_EXECUTION_FAILED':null;}
  finally{active=false;}
  return view(r);
 }
 function cancel(c,id){
  const r=get(c,id),v=r.record;
  if(v.state==='awaiting_review'){r.session.cancel();v.state='cancelled';}
  else if(v.state==='running'){r.session.cancel();v.state='cancelling';}
  else if(v.state!=='cancelling')deny('COMPARISON_RUN_INACTIVE');
  return view(r);
 }
 function close(){if(active)deny('COMPARISON_BUSY');if(!closed){reader.close();runs.clear();events.clear();closed=true;}}
 return Object.freeze({prepareRead:(c,q)=>{check(c);return reader.prepare(q);},read:(c,q)=>{check(c);return reader.execute(q);},cancelRead:(c,id)=>{check(c);return reader.cancel(id);},prepare,execute,cancel,inspect:(c,id)=>view(get(c,id)),verify:(c,id,result)=>{const r=get(c,id).record;return r.state==='completed'&&equal(result,r.result)&&verifyDocumentComparison(r.manifest,result,owner);},status:c=>{check(c);return {active,retained:runs.size};},close});
}
