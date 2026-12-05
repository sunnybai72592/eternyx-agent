import {createHash} from 'node:crypto';
import {verifyFileAnalysisRecord} from './file-analysis-operator.mjs';
const LIMIT=2*1024*1024,MAX_EXPECTED=8,MAX_SUBMISSIONS=12;
const fail=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function validateFileBatchReferences(refs){
 if(!Array.isArray(refs)||refs.length<1||refs.length>MAX_EXPECTED)fail('FILE_BATCH_REFERENCE_LIMIT');
 const ids=new Set(),digests=new Set(),out=[];
 for(const r of refs){
  if(!exact(r,['eventId','reviewHash'])||!label(r.eventId)||!digest(r.reviewHash)||ids.has(r.eventId)||digests.has(r.reviewHash))fail('FILE_BATCH_INVALID_REFERENCE');
  ids.add(r.eventId);digests.add(r.reviewHash);out.push({eventId:r.eventId,reviewHash:r.reviewHash});
 }
 return out.sort((a,b)=>cmp(a.eventId,b.eventId));
}
function boundedRecord(r){
 try{const s=JSON.stringify(r);return typeof s==='string'&&Buffer.byteLength(s)<=LIMIT;}catch{return false;}
}
// Inputs are untrusted JSON data, never paths or executable instructions.
// null represents a submission that could not be read or parsed by the caller.
export function reconcileFileAnalysisBatch(references,submissions){
 const refs=validateFileBatchReferences(references);
 if(!Array.isArray(submissions)||submissions.length>MAX_SUBMISSIONS)fail('FILE_BATCH_SUBMISSION_LIMIT');
 const expected=new Map(refs.map(r=>[r.eventId,{...r,submissions:0,verified:0,invalid:0,resultHash:null}]));
 let unreadable=0,unrecognized=0,unexpected=0,invalid=0;
 for(const record of submissions){
  if(record===null){unreadable++;continue;}
  if(!boundedRecord(record)){unrecognized++;continue;}
  const id=record?.manifest?.sourceReview?.request?.eventId;
  if(!label(id)){unrecognized++;continue;}
  const row=expected.get(id);
  if(!row){unexpected++;continue;}
  row.submissions++;
  try{
   const summary=verifyFileAnalysisRecord(record,row.reviewHash);
   if(summary.eventId!==id||!digest(summary.resultHash))fail('FILE_BATCH_INVALID_RESULT');
   row.verified++;
   // No source text, task output or untrusted filename in the report.
   if(row.verified===1)row.resultHash=summary.resultHash;
   else row.resultHash=null;
  }catch{row.invalid++;invalid++;}
 }
 const records=[...expected.values()].map(r=>({
  eventId:r.eventId,reviewHash:r.reviewHash,
  state:r.submissions===0?'missing':r.submissions>1?'duplicate':r.verified===1?'verified':'invalid',
  submissions:r.submissions,verifiedSubmissions:r.verified,invalidSubmissions:r.invalid,
  resultHash:r.submissions===1&&r.verified===1?r.resultHash:null
 }));
 const count=state=>records.filter(r=>r.state===state).length;
 const counts={expected:refs.length,submitted:submissions.length,verified:count('verified'),missing:count('missing'),duplicate:count('duplicate'),invalidExpected:count('invalid'),invalidSubmissions:invalid,unexpected,unreadable,unrecognized};
 const body={schema:'eternyx-file-analysis-batch-v1',state:counts.verified===refs.length&&unexpected===0&&unreadable===0&&unrecognized===0?'complete':'incomplete',counts,records,currentFreshnessVerified:false,authenticityVerified:false,executionProven:false,executionAuthorized:false};
 return {...body,reportHash:hash(body)};
}
