import {randomUUID} from 'node:crypto';
import {createGraphSession} from './graph.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const ownerOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const same=(a,b)=>a.actor===b.actor&&a.tenant===b.tenant;
const terminal=new Set(['completed','failed','cancelled','expired']);
// Local control-plane rehearsal ONLY. Caller labels are not authentication.
// No remote provider, network dispatch, user code, or hosted runtime.
export function createComputeController({mode='locked',maxJobs=16,maxActive=2,clock=Date.now}={}){
 if(!['locked','local-rehearsal'].includes(mode)||!integer(maxJobs,1,32)||!integer(maxActive,1,2)||typeof clock!=='function')deny('INVALID_COMPUTE_CONFIG');
 const jobs=new Map();let active=0;
 const enabled=()=>{if(mode!=='local-rehearsal')deny('CLOUD_EXECUTION_LOCKED');};
 const now=()=>{const n=clock();if(!integer(n,0,Number.MAX_SAFE_INTEGER-300000))deny('INVALID_CLOCK');return n;};
 function view(j){return structuredClone({id:j.id,state:j.state,reviewHash:j.reviewHash,createdAt:j.createdAt,expiresAt:j.expiresAt,result:j.result,error:j.error});}
 function expire(j,time){
  if((j.state==='awaiting_review'||j.state==='queued')&&(time<j.createdAt||time>=j.expiresAt)){
   j.graph.cancel();j.state='expired';j.error='JOB_EXPIRED';
  }
 }
 function lookup(owner,id){
  enabled();if(!ownerOK(owner)||typeof id!=='string')deny('JOB_DENIED');
  const j=jobs.get(id);if(!j||!same(j.owner,owner))deny('JOB_DENIED');
  expire(j,now());return j;
 }
 function submit(owner,graph){
  enabled();if(!ownerOK(owner))deny('INVALID_SCOPE');
  if(jobs.size>=maxJobs)deny('JOB_CAPACITY');
  const createdAt=now();
  // Only known deterministic tools and dependency ordering; graph validates
  // before reserving capacity. Reject oversized manifests at admission.
  const copy=structuredClone(graph);
  if(Buffer.byteLength(JSON.stringify(copy),'utf8')>65536)deny('JOB_TOO_LARGE');
  const g=createGraphSession(copy,{context:{...owner,resource:'local-compute'},maxParallel:1,timeoutMs:5000,clock});
  const j={id:randomUUID(),owner:structuredClone(owner),graph:g,reviewHash:g.snapshot().reviewHash,createdAt,expiresAt:createdAt+300000,state:'awaiting_review',result:null,error:null,running:false};
  jobs.set(j.id,j);return {...view(j),graph:copy};
 }
 function approve(owner,id,hash,ttlMs=60000){
  const j=lookup(owner,id);if(j.state!=='awaiting_review')deny('INVALID_JOB_STATE');
  if(hash!==j.reviewHash)deny('REVIEW_MISMATCH');
  if(!integer(ttlMs,1,300000))deny('INVALID_TTL');
  const time=now();if(time<j.createdAt||time>=j.expiresAt){expire(j,time);deny('JOB_EXPIRED');}
  const remaining=Math.min(ttlMs,j.expiresAt-time);
  j.graph.approve(hash,remaining);
  j.expiresAt=time+remaining;j.state='queued';return view(j);
 }
 async function dispatch(owner,id){
  const j=lookup(owner,id);
  if(j.state!=='queued')deny('INVALID_JOB_STATE');
  if(active>=maxActive)deny('COMPUTE_BUSY');
  // Claim synchronously before awaiting. Never retry a consumed grant.
  j.state='running';j.running=true;active++;
  try{
   const result=await j.graph.execute();
   if(j.state==='cancelled')return view(j);
   if(result.state==='completed'&&result.tasks.every(t=>t.state==='verified'&&t.receipt?.status==='verified')){
    j.result=result;j.state='completed';
   }else{j.state='failed';j.error='COMPUTE_FAILED';}
  }catch{if(j.state!=='cancelled'){j.state='failed';j.error='COMPUTE_FAILED';}}
  finally{j.running=false;active--;}
  return view(j);
 }
 function cancel(owner,id){
  const j=lookup(owner,id);
  if(!['awaiting_review','queued','running'].includes(j.state))deny('INVALID_JOB_STATE');
  j.graph.cancel();j.state='cancelled';return view(j);
 }
 function remove(owner,id){
  const j=lookup(owner,id);if(j.running||!terminal.has(j.state))deny('JOB_NOT_REAPABLE');
  jobs.delete(id);return true;
 }
 function list(owner){
  enabled();if(!ownerOK(owner))deny('INVALID_SCOPE');
  const t=now();return [...jobs.values()].filter(j=>same(j.owner,owner)).map(j=>{expire(j,t);return view(j);});
 }
 return Object.freeze({submit,approve,dispatch,cancel,remove,list,status:(owner,id)=>view(lookup(owner,id)),capacity:()=>({mode,retained:jobs.size,active,maxJobs,maxActive})});
}
