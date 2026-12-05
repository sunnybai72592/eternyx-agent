import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {createLocalFileRuntime} from './local-file-runtime.mjs';
import {createNativeDataflow,verifyDataflowResult} from './native-dataflow.mjs';

const fail=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const TTL=300000;
const ops=['text-profile','literal-search','integer-summary','column-totals'];
const validRequest=q=>exact(q,['eventId','sources'])&&label(q.eventId)&&Array.isArray(q.sources)&&q.sources.length>=1&&q.sources.length<=3&&new Set(q.sources.map(s=>s?.file)).size===q.sources.length&&q.sources.every(s=>
 exact(s,['file','operation','query'])&&filename(s.file)&&ops.includes(s.operation)&&(s.operation==='literal-search'?typeof s.query==='string'&&s.query.length>=1&&s.query.length<=256&&s.query.isWellFormed()&&!s.query.includes('\0'):s.query===null));
function integers(content,table){
 // Explicit strict, unquoted ASCII integer CSV subset; not general CSV.
 const raw=content.endsWith('\r\n')?content.slice(0,-2):content.endsWith('\n')?content.slice(0,-1):content;
 const lines=raw.split(/\r\n|\n/);
 if(!lines.length||lines.length>(table?100:1))fail('FILE_ANALYSIS_INVALID_CSV');
 const rows=lines.map(line=>{
  const cells=line.split(',');
  if(cells.length<1||cells.length>(table?20:1000))fail('FILE_ANALYSIS_INVALID_CSV');
  return cells.map(c=>{
   if(!/^-?(?:0|[1-9][0-9]{0,9})$/.test(c)||c==='-0')fail('FILE_ANALYSIS_INVALID_CSV');
   const n=Number(c);if(!Number.isSafeInteger(n)||Math.abs(n)>1e9)fail('FILE_ANALYSIS_INVALID_CSV');return n;
  });
 });
 if(!rows.every(r=>r.length===rows[0].length))fail('FILE_ANALYSIS_INVALID_CSV');
 return table?rows:rows[0];
}
function compile(request,receipts){
 const tasks=request.sources.map((s,i)=>{
  const text=receipts[i].content,id='source-'+(i+1);
  if(s.operation==='text-profile')return {id,kind:'literal',tool:'text.stats',input:{text}};
  if(s.operation==='literal-search')return {id,kind:'literal',tool:'text.find',input:{text,query:s.query}};
  if(s.operation==='integer-summary')return {id,kind:'literal',tool:'math.summary',input:{values:integers(text,false)}};
  return {id,kind:'literal',tool:'data.columnTotals',input:{rows:integers(text,true)}};
 });
 // Only combine like metrics; no cross-unit numeric totals are inferred.
 for(const [op,field,id] of [['text-profile','words','total-words'],['literal-search','count','total-matches'],['column-totals','rowCount','total-rows']]){
  const indexes=request.sources.map((s,i)=>({s,i})).filter(({s})=>s.operation===op);
  if(indexes.length>1&&(op!=='literal-search'||indexes.every(({s})=>s.query===indexes[0].s.query)))tasks.push({id,kind:'derived',tool:'math.sum',refs:indexes.map(({i})=>({taskId:'source-'+(i+1),field}))});
 }
 return {objective:'Reviewed local file analysis: '+request.eventId,tasks};
}
function checkSources(m,receipts,scope){
 if(!exact(m,['schema','scope','request','sources','createdAt','expiresAt'])||m.schema!=='eternyx-file-analysis-source-v1'||!scopeOK(scope)||!equal(m.scope,scope)||!validRequest(m.request)||!Number.isSafeInteger(m.createdAt)||m.createdAt<0||!Number.isSafeInteger(m.expiresAt)||m.expiresAt!==m.createdAt+TTL||!Array.isArray(m.sources)||!Array.isArray(receipts)||m.sources.length!==m.request.sources.length||receipts.length!==m.sources.length)return false;
 for(let i=0;i<m.sources.length;i++){
  const f=m.sources[i],r=receipts[i];
  if(!exact(f,['schema','scope','eventId','file','operation','bytes','sha256'])||f.schema!=='eternyx-file-review-v1'||!equal(f.scope,scope)||f.eventId!=='source-'+(i+1)||f.file!==m.request.sources[i].file||f.operation!=='read-utf8'||!Number.isSafeInteger(f.bytes)||f.bytes<0||f.bytes>65536||!hex(f.sha256))return false;
  if(!exact(r,['schema','reviewHash','content','bytes','sha256','readOnly','networkUsed','resultHash'])||typeof r.content!=='string'||!r.content.isWellFormed()||r.content.includes('\0')||r.content.length>65536)return false;
  const bytes=Buffer.from(r.content,'utf8');
  const body={schema:'eternyx-file-receipt-v1',reviewHash:hash(f),content:r.content,bytes:bytes.length,sha256:sha(bytes),readOnly:true,networkUsed:false};
  if(bytes.length!==f.bytes||body.sha256!==f.sha256||!equal(r,{...body,resultHash:hash(body)}))return false;
 }
 return true;
}
function resultFor(manifest,receipts,dataflowResult){
 const body={schema:'eternyx-file-analysis-result-v1',reviewHash:hash(manifest),sourceReceipts:receipts,dataflowResult,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function verifyFileAnalysis(manifest,result,scope,expectedReviewHash){
 try{
  if(!exact(manifest,['schema','scope','sourceReview','sourceReviewHash','dataflow','createdAt','expiresAt'])||manifest.schema!=='eternyx-file-analysis-v1'||!scopeOK(scope)||!equal(manifest.scope,scope)||!hex(expectedReviewHash)||hash(manifest)!==expectedReviewHash||
   !exact(result,['schema','reviewHash','sourceReceipts','dataflowResult','externalActions','resultHash'])||!checkSources(manifest.sourceReview,result.sourceReceipts,scope)||
   manifest.sourceReviewHash!==hash(manifest.sourceReview)||!Number.isSafeInteger(manifest.createdAt)||manifest.createdAt<manifest.sourceReview.createdAt||manifest.createdAt>=manifest.sourceReview.expiresAt||manifest.expiresAt!==manifest.createdAt+TTL||!Number.isSafeInteger(manifest.expiresAt))return false;
  const plan=compile(manifest.sourceReview.request,result.sourceReceipts);
  if(manifest.dataflow?.eventId!==manifest.sourceReview.request.eventId||!equal(plan,manifest.dataflow.plan)||!verifyDataflowResult(manifest.dataflow,result.dataflowResult,scope))return false;
  return equal(result,resultFor(manifest,result.sourceReceipts,result.dataflowResult));
 }catch{return false;}
}

// Trusted local one-mission session. File bytes are data, never interpreted as
// executable instructions. All source reads and execution require separate reviews.
export function createFileAnalysis({mode='locked',root,scope,allowedFiles,clock=Date.now,timeoutMs=5000}={}){
 if(mode!=='local-rehearsal')fail('FILE_ANALYSIS_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function')fail('FILE_ANALYSIS_CONFIG');
 const owner=structuredClone(scope),files=createLocalFileRuntime({mode,root,scope:owner,allowedFiles,clock,maxRuns:3});
 const flow=createNativeDataflow({mode,scope:owner,clock,timeoutMs,maxRuns:1});
 let record=null,sourceRuns=[],receipts=[],inner=null,active=false,closed=false,last=-1;
 function now(){if(closed)fail('FILE_ANALYSIS_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)fail('FILE_ANALYSIS_CLOCK');last=t;return t;}
 function check(c){now();if(!equal(c,owner))fail('FILE_ANALYSIS_SCOPE');}
 function view(){return structuredClone(record);}
 function expire(){if(record&&['awaiting_source_review','awaiting_execution_review'].includes(record.state)&&now()>=record.manifest.expiresAt)record.state='expired';}
 function prepare(c,q){
  check(c);if(record)fail('FILE_ANALYSIS_CAPACITY');if(!validRequest(q))fail('FILE_ANALYSIS_REQUEST');
  const request=structuredClone(q);
  try{
   sourceRuns=request.sources.map((s,i)=>files.prepare({eventId:'source-'+(i+1),file:s.file}));
   const createdAt=now(),manifest={schema:'eternyx-file-analysis-source-v1',scope:owner,request,sources:sourceRuns.map(r=>r.manifest),createdAt,expiresAt:Math.min(...sourceRuns.map(r=>r.expiresAt))};
   // All source grants must share the same conservative deadline. Use the
   // earliest source creation timestamp as the review's time anchor.
   manifest.createdAt=manifest.expiresAt-TTL;
   record={state:'awaiting_source_review',manifest,reviewHash:hash(manifest),result:null};return view();
  }catch(e){record={state:'failed',manifest:null,reviewHash:null,result:null};throw e;}
 }
 function approveSources(c,q){
  check(c);expire();
  if(record?.state!=='awaiting_source_review')fail('FILE_ANALYSIS_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='READ '+record.reviewHash)fail('FILE_ANALYSIS_SOURCE_APPROVAL');
  const sourceReview=record.manifest,sourceReviewHash=record.reviewHash;
  record.state='failed';
  try{
   receipts=sourceRuns.map(r=>{
    const done=files.execute({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
    if(done.state!=='completed'||!files.verifyReceipt(r.id,done.result))fail('FILE_ANALYSIS_SOURCE_CHANGED');
    return done.result;
   });
   if(!checkSources(sourceReview,receipts,owner))fail('FILE_ANALYSIS_SOURCE_INTEGRITY');
   const plan=compile(sourceReview.request,receipts);
   inner=flow.prepare(owner,{eventId:sourceReview.request.eventId,plan});
   const createdAt=inner.createdAt;
   if(now()>=sourceReview.expiresAt)fail('FILE_ANALYSIS_SOURCE_EXPIRED');
   const manifest={schema:'eternyx-file-analysis-v1',scope:owner,sourceReview,sourceReviewHash,dataflow:inner.manifest,createdAt,expiresAt:inner.expiresAt};
   record={state:'awaiting_execution_review',manifest,reviewHash:hash(manifest),result:null};return view();
  }catch(e){receipts=[];throw e;}
 }
 async function execute(c,q){
  check(c);expire();if(record?.state!=='awaiting_execution_review')fail('FILE_ANALYSIS_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='APPROVE '+record.reviewHash)fail('FILE_ANALYSIS_EXECUTION_APPROVAL');
  active=true;record.state='running';
  try{
   const done=await flow.execute(owner,{id:inner.id,reviewHash:inner.reviewHash,confirmation:'APPROVE '+inner.reviewHash});
   if(done.state!=='completed'||now()>=record.manifest.expiresAt){record.state=done.state==='cancelled'?'cancelled':'failed';return view();}
   const result=resultFor(record.manifest,receipts,done.result);
   if(!verifyFileAnalysis(record.manifest,result,owner,record.reviewHash))fail('FILE_ANALYSIS_RESULT');
   record.result=result;record.state='completed';
  }catch{record.state='failed';}
  finally{active=false;receipts=[];}
  return view();
 }
 function cancel(c){check(c);expire();if(record?.state==='running'){flow.cancel(owner,inner.id);return view();}
  if(!['awaiting_source_review','awaiting_execution_review'].includes(record?.state))fail('FILE_ANALYSIS_INACTIVE');
  record.state='cancelled';receipts=[];return view();}
 function close(){if(active)fail('FILE_ANALYSIS_BUSY');if(!closed){files.close();flow.close();receipts=[];sourceRuns=[];record=null;closed=true;}}
 return Object.freeze({prepare,approveSources,execute,cancel,inspect:c=>{check(c);expire();return view();},close});
}
