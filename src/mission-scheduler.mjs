import {classifyFailure} from './retry-policy.mjs';
import {createHash} from 'node:crypto';
const evidenceHash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

// Shared local scheduling over already-approved durable queues. The outer
// ledger is not a replacement for each queue's verified result/claim checks.
const deny=code=>{throw Error(code)};
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const due=(r,t)=>r.nextAttemptAt==null||(Number.isSafeInteger(r.nextAttemptAt)&&r.nextAttemptAt<=t);
const noClaim=new Set(['OBJECTIVE_QUEUE_BUSY','DURABLE_DATAFLOW_BUSY','DURABLE_KNOWLEDGE_BUSY','DURABLE_KNOWLEDGE_INACTIVE','DURABLE_DATAFLOW_INACTIVE']);
const interrupted=error=>({outcome:'interrupted',error});
function recordOutcome(record,id,expectedReviewHash,field){
 if(!record||record[field]!==id||record.reviewHash!==expectedReviewHash)return interrupted('QUEUE_EVIDENCE_MISMATCH');
 if(record.state==='completed'&&record.result&&hash(record.result.resultHash))return {outcome:'completed'};
 if(['cancelled','expired','invalidated'].includes(record.state))return {outcome:'failed',error:'QUEUE_'+record.state.toUpperCase()};
 if(record.state==='failed')return {outcome:'failed',error:'QUEUE_TERMINAL_FAILURE'};
 return interrupted('QUEUE_OUTCOME_UNCERTAIN');
}

export function objectiveAdapter(kind,scope){
 if(!label(kind))deny('INVALID_SCHEDULER_ADAPTER');
 return {
  kind,scope,
  ready(t){return scope.list().filter(r=>r.state==='approved'&&due(r,t)).map(r=>({id:r.id,priority:r.manifest.priority,reviewHash:r.reviewHash}));},
  claim(id){return scope.claimNext(id);},
  recoveryEvidence(id){
   const r=scope.inspect(id),checkpoints=scope.checkpoints(id);
   return {id:r.id,reviewHash:r.reviewHash,state:r.state,error:r.error,innerFence:r.fence,resultHash:r.result?.resultHash??null,checkpointHash:evidenceHash(checkpoints),checkpointCount:checkpoints.length,resumeHash:r.state==='approved'?scope.recoveryResumeReceipt(id):null};
  },
  resumeReviewed(b,reconciliationHash){
   return scope.resume({id:b.workId,reviewHash:b.reviewHash,confirmation:'RESUME '+b.reviewHash,fence:b.innerFence,checkpointHash:b.checkpointHash,reconciliationHash});
  },
  async execute(claim,candidate){
   if(claim.id!==candidate.id||claim.reviewHash!==candidate.reviewHash)return interrupted('QUEUE_REVIEW_MISMATCH');
   return recordOutcome(await scope.dispatchClaim(claim),candidate.id,candidate.reviewHash,'id');
  }
 };
}
// Retain the old entry point, but never dispatch raw event IDs as approvals.
export function missionAdapter(kind,queue,{eventIds}={}){
 const adapter=approvedRunAdapter(kind,queue);
 if(eventIds===undefined)return adapter;
 if(typeof eventIds!=='function')deny('INVALID_SCHEDULER_ADAPTER');
 return {...adapter,ready(t){const ids=new Set(eventIds());return adapter.ready(t).filter(r=>ids.has(r.id));}};
}
export function approvedRunAdapter(kind,queue){
 if(!label(kind)||!queue||typeof queue.approved!=='function'||typeof queue.claimApproved!=='function'||typeof queue.dispatchClaim!=='function')deny('INVALID_SCHEDULER_ADAPTER');
 return {
  kind,scope:null,
  ready(t){return queue.approved().filter(r=>due(r,t)).map(r=>({id:r.eventId,priority:0,reviewHash:r.reviewHash}));},
  claim(id){return queue.claimApproved(id);},
  recoveryEvidence(id){
   const r=queue.inspect(id);
   return {id:r.eventId,reviewHash:r.reviewHash,state:r.state,resultHash:r.result?.resultHash??null};
  },
  async execute(claim,candidate){
   if(claim.eventId!==candidate.id)return interrupted('QUEUE_REVIEW_MISMATCH');
   return recordOutcome(await queue.dispatchClaim(claim),candidate.id,candidate.reviewHash,'eventId');
  }
 };
}

function checkedOutcome(value){
 if(value?.outcome==='completed')return {outcome:'completed'};
 if(value?.outcome==='interrupted')return interrupted(typeof value.error==='string'&&value.error.length<=128&&value.error.length?value.error:'QUEUE_OUTCOME_UNCERTAIN');
 if(value?.outcome!=='failed'||typeof value.error!=='string'||!value.error.length||value.error.length>128)return interrupted('QUEUE_OUTCOME_UNCERTAIN');
 // An error code alone does not establish absence of partial work. Only a
 // trusted adapter's explicit retrySafe assertion can request a retry.
 if(classifyFailure(value.error)==='retryable'&&value.retrySafe!==true)return interrupted(value.error);
 return {outcome:'failed',error:value.error};
}
export async function runScheduler(scheduler,adapters,{maxRounds=50,maxConcurrent=2,onEvent=null}={}){
 if(!Number.isSafeInteger(maxRounds)||maxRounds<1||maxRounds>1000)deny('INVALID_SCHEDULER_ROUNDS');
 if(!Number.isSafeInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>4)deny('INVALID_SCHEDULER_CONCURRENCY');
 if(!Array.isArray(adapters)||adapters.length>16||adapters.some(a=>!a||!label(a.kind)||typeof a.ready!=='function'||typeof a.claim!=='function'||typeof a.execute!=='function')||new Set(adapters.map(a=>a.kind)).size!==adapters.length)deny('INVALID_SCHEDULER_ADAPTER');
 if(!Number.isSafeInteger(scheduler.heartbeatMs)||scheduler.heartbeatMs<1||scheduler.heartbeatMs>=scheduler.leaseMs)deny('INVALID_SCHEDULER_HEARTBEAT');
 const notify=e=>{try{onEvent?.(e)}catch{/* monitoring is not authority */}};
 const results=[];
 function settle(key,claim,outcome){
  try{const decision=scheduler.settle(claim,outcome.outcome,{error:outcome.error});results.push({key,claim,outcome,decision});}
  catch(e){results.push({key,claim,outcome,decision:{state:'lost',reason:e.message}});}
 }
 async function runHeld(adapter,candidate,key,claim,held){
  let lost=false;
  const timer=setInterval(()=>{
   if(lost)return;
   try{scheduler.renew(claim);notify({kind:'lease_renewed',key});}
   catch(e){lost=true;notify({kind:'lease_lost',key,reason:e.message});}
  },scheduler.heartbeatMs);
  timer.unref?.();
  let outcome;
  try{outcome=checkedOutcome(await adapter.execute(held,candidate));}
  catch{outcome=interrupted('QUEUE_DISPATCH_UNCERTAIN');}
  finally{clearInterval(timer);}
  // If renewal failed, do not publish any outer success, even if the
  // inner queue subsequently reports completion. Reconciliation is manual.
  if(lost){
   results.push({key,claim,outcome,decision:{state:'lost',reason:'SCHEDULER_HEARTBEAT_LOST'}});
   return;
  }
  settle(key,claim,outcome);
 }
 for(let round=0;round<maxRounds;round++){
  const running=[];
  const t=scheduler.admissionTime();
  // Rotate starting engine each wave; the cap is per invocation, not a
  // distributed global limit. Each queue retains its own concurrency rules.
  const ordered=adapters.slice(round%Math.max(1,adapters.length)).concat(adapters.slice(0,round%Math.max(1,adapters.length)));
  for(const adapter of ordered){
   if(running.length>=maxConcurrent)break;
   let ready;
   try{ready=adapter.ready(t);if(!Array.isArray(ready)||ready.length>1024)deny('INVALID_SCHEDULER_CANDIDATES');}
   catch(e){notify({kind:'queue_read_refused',store:adapter.kind,reason:e.message});continue;}
   const seen=new Set();
   for(const candidate of ready){
    if(running.length>=maxConcurrent)break;
    if(!candidate||!label(candidate.id)||!hash(candidate.reviewHash)||seen.has(candidate.id))continue;
    seen.add(candidate.id);
    const key=adapter.kind+':'+candidate.id;
    let claim;
    try{claim=scheduler.claim(adapter.kind,candidate.id,candidate.reviewHash);}
    catch(e){notify({kind:'claim_refused',key,reason:e.message});continue;}
    let held;
    try{held=adapter.claim(candidate.id,candidate);}
    catch(e){
     if(noClaim.has(e.message)){try{scheduler.release(claim)}catch{}}
     else settle(key,claim,interrupted('QUEUE_CLAIM_UNCERTAIN'));
     notify({kind:'queue_claim_refused',key,reason:e.message});continue;
    }
    if(!held){try{scheduler.release(claim)}catch{}continue;}
    if(Number.isSafeInteger(held.fence)){
     try{scheduler.bindInner(claim,held.fence);}
     catch(e){settle(key,claim,interrupted('QUEUE_INNER_BINDING_FAILED'));continue;}
    }
    running.push(runHeld(adapter,candidate,key,claim,held));
   }
  }
  if(!running.length)break;
  await Promise.allSettled(running);
 }
 return results;
}
