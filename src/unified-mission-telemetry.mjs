import {createHash} from 'node:crypto';
const deny=()=>{throw Error('UNIFIED_TELEMETRY_INTEGRITY');};
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const kind=r=>r.manifest.dataflow.schema==='eternyx-conditional-v1'?'conditional':'native';
// Journal records have already undergone plan and semantic receipt validation.
// Timing itself is an observation from the trusted local runtime, not attestation.
export function createMissionTelemetry(db,rows,t){
 const raw=db.prepare('SELECT * FROM mission_telemetry ORDER BY rowid LIMIT 17').all(),byId=new Map(rows.map(r=>[r.eventId,r]));
 if(raw.length>16)deny();
 const samples=raw.map(v=>{
  const r=byId.get(v.event_id);
  if(!r||v.review_hash!==r.reviewHash||!uuid(v.claim_id)||!['direct','fifo','reviewed-schedule'].includes(v.dispatch_mode)||
     (v.dispatch_mode==='reviewed-schedule'?!hex(v.schedule_hash):v.schedule_hash!==null)||
     !int(v.started_at,r.manifest.createdAt,Math.min(t,r.manifest.expiresAt-1))||
     (v.dispatch_mode==='direct'?v.approved_at!==null:!int(v.approved_at,r.manifest.createdAt,v.started_at))||
     v.outcome!==r.state)deny();
  if(v.outcome==='running'){
   if(v.claim_id!==r.claimId||v.finished_at!==null||v.elapsed_ms!==null||v.result_hash!==null)deny();
  }else{
   if(!['completed','failed','cancelled','expired','interrupted'].includes(v.outcome)||!int(v.finished_at,v.started_at,t)||
      (v.outcome==='interrupted'?v.elapsed_ms!==null:!int(v.elapsed_ms,0,Number.MAX_SAFE_INTEGER))||
      v.result_hash!==(r.result?.resultHash??null))deny();
  }
  const taskCount=r.manifest.dataflow.plan.tasks.length;
  return {eventId:r.eventId,kind:kind(r),reviewHash:r.reviewHash,dispatchMode:v.dispatch_mode,scheduleHash:v.schedule_hash,approvedAt:v.approved_at,startedAt:v.started_at,finishedAt:v.finished_at,
   queueWaitMs:v.approved_at===null?null:v.started_at-v.approved_at,elapsedMs:v.elapsed_ms,outcome:v.outcome,resultHash:v.result_hash,taskCount,
   verifiedTasks:r.result?.dataflowResult.verifiedCount??r.result?.dataflowResult.tasks.length??0,
   skippedTasks:r.result?.dataflowResult.skippedCount??0,nominalTaskTimerMs:taskCount*r.manifest.dataflow.limits.timeoutMs};
 });
 // A current claim must have telemetry; older terminal records remain unmeasured.
 if(rows.some(r=>r.state==='running'&&!samples.some(v=>v.eventId===r.eventId)))deny();
 return samples;
}
function stats(v){
 const a=[...v].sort((x,y)=>x-y),n=a.length;
 return {samples:n,min:n?a[0]:null,median:n?n%2?a[(n-1)/2]:(a[n/2-1]+a[n/2])/2:null,max:n?a[n-1]:null};
}
export function summarizeMissionTelemetry(samples,rows,scope){
 const byKind={};
 for(const k of ['native','conditional']){
  const a=samples.filter(v=>v.kind===k),finished=a.filter(v=>v.outcome!=='running'),complete=finished.filter(v=>v.outcome==='completed');
  byKind[k]={claims:a.length,terminal:finished.length,completed:complete.length,failed:finished.filter(v=>v.outcome==='failed').length,
   cancelled:finished.filter(v=>v.outcome==='cancelled').length,expired:finished.filter(v=>v.outcome==='expired').length,interrupted:finished.filter(v=>v.outcome==='interrupted').length,
   elapsedMs:stats(finished.filter(v=>v.elapsedMs!==null).map(v=>v.elapsedMs)),completedElapsedMs:stats(complete.map(v=>v.elapsedMs)),
   queueWaitMs:stats(a.filter(v=>v.queueWaitMs!==null).map(v=>v.queueWaitMs)),
   completedTimerAllowanceExceeded:complete.filter(v=>v.elapsedMs>v.nominalTaskTimerMs).length,
   verifiedTasks:complete.reduce((n,v)=>n+v.verifiedTasks,0),skippedTasks:complete.reduce((n,v)=>n+v.skippedTasks,0)};
 }
 const body={schema:'eternyx-unified-telemetry-v1',scope,retained:rows.length,measuredClaims:samples.length,unmeasuredTerminal:rows.filter(r=>['completed','failed','interrupted'].includes(r.state)&&!samples.some(v=>v.eventId===r.eventId)).map(r=>({eventId:r.eventId,kind:kind(r),state:r.state})),
  byKind,samples,assurance:'trusted-local-observations-only',automaticPolicyChanges:false};
 return {...body,reportHash:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
}
