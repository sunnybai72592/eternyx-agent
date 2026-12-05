import {createHash} from 'node:crypto';
import {validateSchedulePolicy,buildMissionSchedule} from './unified-mission-scheduler.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function validateAdaptivePolicy(p){
 if(!exact(p,['basePolicy','minimumSamples','marginPercent','order'])||
 !int(p.minimumSamples,2,16)||!int(p.marginPercent,0,200)||!['baseline','observed-duration'].includes(p.order))deny('UNIFIED_ADAPTIVE_POLICY');
 return {basePolicy:validateSchedulePolicy(p.basePolicy),minimumSamples:p.minimumSamples,marginPercent:p.marginPercent,order:p.order};
}
// Internal caller supplies journal-validated telemetry and records in the same
// transaction. Timing observations are not authenticated or a runtime bound.
export function buildAdaptiveSchedule(rows,t,policy,scope,samples){
 const p=validateAdaptivePolicy(policy),base=buildMissionSchedule(rows,t,p.basePolicy,scope);
 if(!Array.isArray(samples)||samples.length>16)deny('UNIFIED_ADAPTIVE_EVIDENCE');
 // Only completed observations with matching engine and declared task count
 // enter the calibration. Non-success outcomes remain visible but unused.
 const evidence=samples.map(s=>({
  eventId:s.eventId,kind:s.kind,taskCount:s.taskCount,reviewHash:s.reviewHash,
  outcome:s.outcome,elapsedMs:s.elapsedMs,resultHash:s.resultHash
 })).sort((a,b)=>a.eventId<b.eventId?-1:a.eventId>b.eventId?1:0);
 if(evidence.some(s=>!int(s.taskCount,1,8)||
  (s.outcome==='completed'&&!int(s.elapsedMs,0,Number.MAX_SAFE_INTEGER))))deny('UNIFIED_ADAPTIVE_EVIDENCE');
 const candidates=base.candidates.map((c,index)=>{
  const matching=evidence.filter(s=>s.outcome==='completed'&&s.kind===c.kind&&s.taskCount===c.taskCount);
  const observedMaxMs=matching.length?Math.max(...matching.map(s=>s.elapsedMs)):null;
  const calibrated=matching.length>=p.minimumSamples;
  // Saturate above the maximum possible policy allowance. A very large
  // observation must deny admission, never overflow or wrap into eligibility.
  const observationAllowanceMs=calibrated?Math.min(300001,Math.ceil(Math.min(300001,observedMaxMs)*(100+p.marginPercent)/100)+p.basePolicy.reserveMs):null;
  const effectiveForecastMs=Math.max(c.forecastMs,observationAllowanceMs??0);
  const reasons=[...c.reasons];
  if(effectiveForecastMs>p.basePolicy.maxForecastMs&&!reasons.includes('forecast-limit'))reasons.push('observed-forecast-limit');
  if(c.expiresAt-t<=effectiveForecastMs&&!reasons.includes('insufficient-review-window'))reasons.push('observed-review-window');
  return {...c,index,calibration:calibrated?'observed':'insufficient-history',sampleCount:matching.length,
   sampleEventIds:matching.map(s=>s.eventId),observedMaxMs,observationAllowanceMs,effectiveForecastMs,eligible:reasons.length===0,reasons};
 });
 if(p.order==='observed-duration')candidates.sort((a,b)=>a.effectiveForecastMs-b.effectiveForecastMs||a.index-b.index);
 const body={schema:'eternyx-adaptive-schedule-v1',scope,policy:p,baselineScheduleHash:base.scheduleHash,
  evidenceHash:digest(evidence),evidenceCount:evidence.length,completedEvidenceCount:evidence.filter(s=>s.outcome==='completed').length,
  blockedByRunning:base.blockedByRunning,candidates:candidates.map(({index,...c})=>c),
  selectedEventId:base.blockedByRunning?null:candidates.find(c=>c.eligible)?.eventId??null,
  assurance:'trusted-local-heuristic-only',automaticPolicyChanges:false,externalActions:false};
 return {...body,scheduleHash:digest(body)};
}
