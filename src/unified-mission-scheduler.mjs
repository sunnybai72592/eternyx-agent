import {createHash} from 'node:crypto';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function validateSchedulePolicy(p){
 if(!exact(p,['order','maxTasks','maxPlanBytes','maxWorkUnits','maxForecastMs','reserveMs'])||!['fifo','earliest-deadline','smallest-workload'].includes(p.order)||!int(p.maxTasks,1,8)||!int(p.maxPlanBytes,1,65536)||!int(p.maxWorkUnits,1,512)||!int(p.maxForecastMs,1,300000)||!int(p.reserveMs,0,30000))deny('UNIFIED_SCHEDULE_POLICY');
 return {order:p.order,maxTasks:p.maxTasks,maxPlanBytes:p.maxPlanBytes,maxWorkUnits:p.maxWorkUnits,maxForecastMs:p.maxForecastMs,reserveMs:p.reserveMs};
}
// Accounting units describe bounded, declared work, not actual CPU use.
// Every conditional branch is counted, including alternatives that may skip.
function estimate(m,reserveMs){
 const tasks=m.plan.tasks;
 const workUnits=tasks.reduce((n,t)=>n+1+(t.kind==='literal'?Math.ceil(Buffer.byteLength(JSON.stringify(t.input))/256):t.refs.length)+(t.when?1:0),0);
 // Serial upper allowance for task timers plus a publication/cleanup reserve.
 // Worker startup, termination and host scheduling can exceed the allowance.
 const forecastMs=tasks.length*m.limits.timeoutMs+reserveMs;
 return {taskCount:tasks.length,planBytes:Buffer.byteLength(JSON.stringify(m.plan)),workUnits,forecastMs};
}
export function buildMissionSchedule(rows,now,policy,scope){
 const p=validateSchedulePolicy(policy);
 const running=rows.find(r=>r.state==='running');
 const candidates=rows.filter(r=>r.state==='approved').map((r,index)=>{
  const e=estimate(r.manifest.dataflow,p.reserveMs),reasons=[];
  if(e.taskCount>p.maxTasks)reasons.push('task-limit');
  if(e.planBytes>p.maxPlanBytes)reasons.push('plan-byte-limit');
  if(e.workUnits>p.maxWorkUnits)reasons.push('work-unit-limit');
  if(e.forecastMs>p.maxForecastMs)reasons.push('forecast-limit');
  if(r.manifest.expiresAt-now<=e.forecastMs)reasons.push('insufficient-review-window');
  return {index,eventId:r.eventId,kind:r.manifest.dataflow.schema==='eternyx-conditional-v1'?'conditional':'native',reviewHash:r.reviewHash,approvedAt:r.approvedAt,expiresAt:r.manifest.expiresAt,...e,eligible:reasons.length===0,reasons};
 });
 candidates.sort((a,b)=>{
  const priority=p.order==='earliest-deadline'?a.expiresAt-b.expiresAt:p.order==='smallest-workload'?a.workUnits-b.workUnits:0;
  return priority||a.approvedAt-b.approvedAt||a.index-b.index;
 });
 const selected=running?null:candidates.find(r=>r.eligible)?.eventId??null;
 const body={schema:'eternyx-unified-schedule-v1',scope,policy:p,blockedByRunning:running?.eventId??null,candidates:candidates.map(({index,...r})=>r),selectedEventId:selected,externalActions:false};
 return {...body,scheduleHash:digest(body)};
}
