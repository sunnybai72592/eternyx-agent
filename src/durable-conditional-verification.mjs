import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {verifyConditionalResult} from './conditional-mission.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
export function verifyDurableConditionalRecord(record,scope,expectedReviewHash){
 try{
  if(!exact(record,['eventId','manifest','reviewHash','state','result'])||record.state!=='completed'||typeof expectedReviewHash!=='string'||!/^[a-f0-9]{64}$/.test(expectedReviewHash)||record.reviewHash!==expectedReviewHash)return false;
  const m=record.manifest,r=record.result;
  if(!exact(m,['schema','scope','eventId','createdAt','expiresAt','dataflow'])||m.schema!=='eternyx-durable-conditional-v1'||!equal(m.scope,scope)||m.eventId!==record.eventId||m.dataflow?.eventId!==m.eventId||!Number.isSafeInteger(m.createdAt)||m.createdAt<0||!Number.isSafeInteger(m.expiresAt)||m.expiresAt!==m.createdAt+300000||hash(m)!==expectedReviewHash||!verifyConditionalResult(m.dataflow,r?.dataflowResult,scope))return false;
  const b={schema:'eternyx-durable-conditional-result-v1',reviewHash:expectedReviewHash,dataflowResult:r.dataflowResult,externalActions:false};
  return equal(r,{...b,resultHash:hash(b)});
 }catch{return false;}
}
