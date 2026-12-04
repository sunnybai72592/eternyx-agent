import {createWorkforce} from './workforce.mjs';
import {createComputeController} from './compute-controller.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
// One trusted local batch. No hosted identity, arbitrary code, external actions,
// persistence, or autonomous approval. All inputs validated before planning.
export function createExecutiveBatch({mode='locked',adapter,owner,objectives,maxPlanning=2,maxExecution=2,clock=Date.now}={}){
 if(mode!=='local-rehearsal')deny('EXECUTIVE_LOCKED');
 if(!exact(owner,['actor','tenant'])||!label(owner.actor)||!label(owner.tenant)||typeof clock!=='function')deny('INVALID_SCOPE');
 if(!integer(maxPlanning,1,4)||!integer(maxExecution,1,2))deny('INVALID_EXECUTIVE_LIMIT');
 if(!Array.isArray(objectives)||objectives.length<1||objectives.length>8)deny('INVALID_BATCH');
 const entries=structuredClone(objectives);
 for(const e of entries){
  if(!exact(e,['objective','priority'])||typeof e.objective!=='string'||!e.objective.trim()||!e.objective.isWellFormed()||Buffer.byteLength(e.objective,'utf8')>2000||!integer(e.priority,0,2))deny('INVALID_BATCH');
 }
 const scope=structuredClone(owner);
 const planner=createWorkforce({adapter,context:{...scope,resource:'local-compute'},maxParallel:maxPlanning,maxRetained:Math.max(maxPlanning,entries.length),clock});
 const compute=createComputeController({mode:'local-rehearsal',maxJobs:entries.length,maxActive:maxExecution,clock});
 const records=new Map();
 let started=false,dispatching=false;
 function lookup(id){const r=records.get(id);if(!r)deny('BATCH_MISSION_NOT_FOUND');return r;}
 function view(r){
  const plan=planner.inspect(r.id),job=r.jobId?compute.status(scope,r.jobId):null;
  return structuredClone({id:r.id,objective:r.objective,priority:r.priority,state:job?.state??(r.error?'failed':plan.state),reviewHash:job?.reviewHash??null,graph:r.graph??null,result:job?.result??null,error:job?.error??r.error??plan.session.failure,unsupported:plan.session.unsupported});
 }
 function snapshot(){return {started,dispatching,activePlanning:planner.status().activePlanning,activeExecution:compute.capacity().active,maxPlanning,maxExecution,missions:[...records.values()].map(view)};}
 function start(){
  if(started)deny('BATCH_ALREADY_STARTED');started=true;
  // Highest priority first, stable original order within a priority.
  const ordered=entries.map((e,i)=>({...e,i})).sort((a,b)=>b.priority-a.priority||a.i-b.i);
  for(const e of ordered){
   const p=planner.submit(e.objective,{priority:e.priority});
   const r={id:p.id,objective:e.objective,priority:e.priority,jobId:null,graph:null,error:null,ready:null};
   records.set(r.id,r);
   r.ready=planner.waitForPlan(r.id).then(()=>{
    // Re-read current state: cancellation may have occurred between promise continuations.
    const plan=planner.inspect(r.id);
    if(plan.state!=='awaiting_review')return;
    try{
     // Preserve original sequential task order. Do not invent dependencies or
     // expand the model's tool inputs. Only the graph hash may be approved.
     const tasks=plan.session.mission.tasks.map((task,i,all)=>({...task,dependsOn:i?[all[i-1].id]:[]}));
     const graph={objective:plan.session.mission.objective,tasks};
     const job=compute.submit(scope,graph);
     r.graph=job.graph;r.jobId=job.id;
    }catch{r.error='COMPUTE_ADMISSION_FAILED';}
   }).catch(()=>{r.error='PLANNING_FAILED';});
  }
  return snapshot();
 }
 async function waitForReviews(){
  if(!started)deny('BATCH_NOT_STARTED');
  await Promise.all([...records.values()].map(r=>r.ready));return snapshot();
 }
 function approve(id,hash,ttlMs){
  const r=lookup(id);if(!r.jobId)deny('REVIEW_NOT_READY');
  compute.approve(scope,r.jobId,hash,ttlMs);return view(r);
 }
 function cancel(id){
  const r=lookup(id);
  if(r.jobId)compute.cancel(scope,r.jobId);
  else{
   if(r.error)deny('INVALID_JOB_STATE');
   planner.cancel(r.id);
  }
  return view(r);
 }
 async function dispatchApproved(ids){
  if(dispatching)deny('BATCH_DISPATCH_BUSY');
  if(!Array.isArray(ids)||ids.length<1||ids.length>8||new Set(ids).size!==ids.length)deny('INVALID_DISPATCH_SET');
  const selected=ids.map(lookup);
  // All selected missions must have individual, current approvals before any
  // execution begins. Expiry/cancellation is rechecked at actual dispatch.
  for(const r of selected)if(!r.jobId||view(r).state!=='queued')deny('BATCH_APPROVAL_REQUIRED');
  dispatching=true;let next=0;
  async function lane(){
   while(next<selected.length){
    const r=selected[next++];
    if(view(r).state!=='queued')continue;
    try{await compute.dispatch(scope,r.jobId);}
    catch{ // Clock expiry or cancellation must not stop independent jobs.
     const state=view(r).state;
     if(state==='queued')compute.cancel(scope,r.jobId);
    }
   }
  }
  try{await Promise.all(Array.from({length:Math.min(maxExecution,selected.length)},()=>lane()));}
  finally{dispatching=false;}
  return selected.map(view);
 }
 return Object.freeze({start,waitForReviews,snapshot,approve,cancel,dispatchApproved,inspect:id=>view(lookup(id))});
}
