import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {verifyDataflowResult} from './native-dataflow.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';

export const durableOperatorScope=Object.freeze({actor:'operator',tenant:'durable-dataflow'});
const states=['awaiting_review','running','completed','failed','cancelled','expired','interrupted'];
const deny=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const summary=r=>({eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,createdAt:r.manifest.createdAt,expiresAt:r.manifest.expiresAt,
 taskCount:r.manifest.dataflow.plan.tasks.length,resultHash:r.result?.resultHash??null});

export function verifyDurableRecord(record){
 if(!exact(record,['eventId','manifest','reviewHash','state','result'])||record.state!=='completed'||!label(record.eventId))deny('INVALID_DURABLE_RECORD');
 const m=record.manifest,r=record.result;
 if(!exact(m,['schema','scope','eventId','createdAt','expiresAt','dataflow'])||m.schema!=='eternyx-durable-dataflow-v1'||
 !equal(m.scope,durableOperatorScope)||m.eventId!==record.eventId||!Number.isSafeInteger(m.createdAt)||m.createdAt<0||
 !Number.isSafeInteger(m.expiresAt)||m.expiresAt!==m.createdAt+300000||m.dataflow?.eventId!==m.eventId||
 hash(m)!==record.reviewHash||!exact(r,['schema','reviewHash','dataflowResult','externalActions','resultHash'])||
 !verifyDataflowResult(m.dataflow,r.dataflowResult,durableOperatorScope))deny('INVALID_DURABLE_RECORD');
 const body={schema:'eternyx-durable-dataflow-result-v1',reviewHash:record.reviewHash,dataflowResult:r.dataflowResult,externalActions:false};
 if(!equal(r,{...body,resultHash:hash(body)}))deny('INVALID_DURABLE_RECORD');
 return {...summary(record),consistent:true,assurance:'internal-consistency-only',authenticityVerified:false,executionProven:false};
}

// All mutation authority stays in the existing durable store. The UI adds
// explicit operator confirmation for cancellation and dead-owner recovery.
export async function runDurableOperator({store,action,eventId,plan,state,review,mode='locked'}={}){
 if(mode!=='local-rehearsal'||!store)deny('DURABLE_OPERATOR_LOCKED');
 if(action==='list'||action==='status'){
  if(state!==undefined&&!states.includes(state))deny('INVALID_STATE');
  const rows=store.list();
  if(action==='status')return {retained:rows.length,capacity:16,remaining:16-rows.length,
   counts:Object.fromEntries(states.map(s=>[s,rows.filter(r=>r.state===s).length])),automaticRetry:false};
  return rows.filter(r=>state===undefined||r.state===state).map(summary);
 }
 if(!label(eventId))deny('INVALID_EVENT');
 if(action==='prepare')return summary(store.prepare({eventId,plan}));
 const record=store.inspect(eventId);
 if(action==='inspect')return summary(record);
 if(action==='review')return {summary:summary(record),manifest:record.manifest};
 if(action==='export'){
  verifyDurableRecord(record);return record;
 }
 if(!['execute','cancel','recover'].includes(action)||typeof review!=='function')deny('INVALID_ACTION');
 const expected=action==='recover'?'running':'awaiting_review';
 if(record.state!==expected)deny('INACTIVE_EVENT');
 const command=(action==='execute'?'APPROVE':action==='cancel'?'CANCEL':'RECOVER')+' '+record.reviewHash;
 const answer=await review(terminalJson({action,eventId,manifest:record.manifest,state:record.state}),command);
 if(answer!==command)deny('EXACT_CONFIRMATION_REQUIRED');
 if(action==='execute'){
  const done=await store.execute({eventId,reviewHash:record.reviewHash,confirmation:answer});
  if(done.state==='completed')verifyDurableRecord(done);
  return summary(done);
 }
 if(action==='cancel')return summary(store.cancel(eventId));
 return summary(store.recover({eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}));
}
