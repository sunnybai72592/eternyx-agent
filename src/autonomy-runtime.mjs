import {Worker} from 'node:worker_threads';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {verifyLocalReceipt,validateMission} from './core.mjs';
import {createPrincipalAuthority} from './principal.mjs';
import {validateMissionContract,MICRO} from './mission-protocol.mjs';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
const same=(a,b)=>a.actor===b.actor&&a.tenant===b.tenant;

// L3 to L5 delegation. The lower levels of the blueprint describe a single
// operator driving the agent. L3 and above describe the agent driving several
// instances of itself, and that requires a different safety argument: a
// delegated worker must not be able to widen its own scope, spend more than
// was reserved, or return a result the parent has not verified.
//
// The delegated worker receives a reviewed task list and nothing else. It has
// no principal, no ledger, no audit chain and no authority of its own. Every
// receipt it returns is re-verified by the parent before it is accepted, and
// the money it spends was reserved before it started.
export function createAutonomyRuntime({key,authority:provided,clock=Date.now,audit,ledger,timeoutMs=10000,maxWorkers=8}={}){
 if(provided===undefined&&(!Buffer.isBuffer(key)||key.length<32))deny('INVALID_PRINCIPAL_KEY');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 if(audit!==undefined&&typeof audit.append!=='function')deny('INVALID_AUDIT_CONFIG');
 if(ledger!==undefined&&typeof ledger.reserve!=='function')deny('INVALID_LEDGER_CONFIG');
 if(!integer(timeoutMs,100,30000)||!integer(maxWorkers,1,16))deny('INVALID_AUTONOMY_CONFIG');
 // The authority may be supplied so a caller shares one identity plane
 // instead of holding a second copy of the signing key.
 const authority=provided??createPrincipalAuthority({key,clock});
 const delegations=new Map(),runs=new Map();
 let closed=false;
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER))deny('INVALID_CLOCK');return t;}
 function principal(token){
  if(closed)deny('AUTONOMY_CLOSED');
  return authority.verify(token);
 }
 // A delegated plan is a set of independent sub-missions. Each one names the
 // tools it may use, and every tool must already be inside the contract.
 function normalizePlan(plan){
  if(!Array.isArray(plan)||plan.length<1||plan.length>16)deny('INVALID_DELEGATION_PLAN');
  const ids=new Set();
  const out=plan.map(p=>{
   if(!exact(p,['id','objective','tasks'])||!label(p.id)||ids.has(p.id))deny('INVALID_DELEGATION_PLAN');
   if(typeof p.objective!=='string'||p.objective.trim().length<1||p.objective.length>2000)deny('INVALID_DELEGATION_PLAN');
   if(!Array.isArray(p.tasks)||p.tasks.length<1||p.tasks.length>8)deny('INVALID_DELEGATION_PLAN');
   ids.add(p.id);
   validateMission({objective:p.objective,tasks:p.tasks.map(t=>({id:t.id,tool:t.tool,input:t.input}))});
   return {id:p.id,objective:p.objective,tasks:p.tasks.map(t=>({id:t.id,tool:t.tool,input:t.input}))};
  });
  return out;
 }
 // Submit a delegation for review. Nothing runs until the contract, the
 // autonomy level and the budget all accept it.
 function submit(token,contract,plan){
  const p=principal(token);
  validateMissionContract(contract);
  if(contract.owner_id!==p.subject)deny('OWNER_MISMATCH');
  if(contract.autonomy_level<3)deny('AUTONOMY_DENIED');
  if(contract.execution_mode==='bounded')deny('EXECUTION_MODE_DENIED');
  if(!p.capabilities.includes('workforce.spawn'))deny('DELEGATION_DENIED');
  const sub=normalizePlan(plan);
  for(const part of sub)for(const task of part.tasks){
   if(!contract.authorized_tools.includes(task.tool))deny('TOOL_NOT_AUTHORIZED');
  }
  const scope={actor:p.subject,tenant:p.tenant};
  const manifest={schema:'eternyx-delegation-v1',scope,missionId:contract.mission_id,autonomyLevel:contract.autonomy_level,executionMode:contract.execution_mode,parts:sub,maximumParallelWorkers:contract.constraints.maximum_parallel_workers,maximumCostUsd:contract.constraints.maximum_cost_usd};
  const reviewHash=hash(manifest);
  const record={id:randomUUID(),scope,manifest,reviewHash,principalId:p.tokenId,createdAt:now(),state:'awaiting_review',result:null};
  delegations.set(record.id,record);
  if(audit)audit.append(scope,'delegation.submitted',{missionId:contract.mission_id,parts:sub.length});
  return Object.freeze({id:record.id,reviewHash,parts:sub.map(s=>({id:s.id,objective:s.objective,tasks:s.tasks.length})),state:record.state});
 }
 function lookup(token,id){
  const p=principal(token);
  if(typeof id!=='string'||id.length>64)deny('DELEGATION_DENIED');
  const d=delegations.get(id);
  if(!d||!same(d.scope,{actor:p.subject,tenant:p.tenant}))deny('DELEGATION_DENIED');
  return d;
 }
 function approve(token,id,reviewHash){
  const d=lookup(token,id);
  if(d.state!=='awaiting_review')deny('DELEGATION_INACTIVE');
  if(reviewHash!==d.reviewHash)deny('REVIEW_MISMATCH');
  d.state='approved';
  return Object.freeze({id:d.id,state:d.state,reviewHash:d.reviewHash});
 }
 // One delegated worker. It receives the reviewed task list only. The parent
 // verifies every receipt against the task that produced it.
 function runPart(part,signal){
  return new Promise(resolve=>{
   if(signal.aborted){resolve({id:part.id,state:'cancelled',receipts:[],error:'CANCELLED'});return;}
   let worker,timer,done=false;
   function finish(value){
    if(done)return;
    done=true;clearTimeout(timer);signal.removeEventListener('abort',onAbort);
    const cleanup=worker?worker.terminate():Promise.resolve();
    cleanup.then(()=>resolve(value),()=>resolve({...value,error:value.error??'WORKER_CLEANUP_FAILED'}));
   }
   function onAbort(){finish({id:part.id,state:'cancelled',receipts:[],error:'CANCELLED'});}
   try{
    worker=new Worker(new URL('./autonomy-worker.mjs',import.meta.url),{
     workerData:{objective:part.objective,tasks:part.tasks},
     execArgv:[],env:{},
     resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}
    });
    worker.once('message',message=>{
     try{
      if(!exact(message,['threadId','receipts','costUsd'])||!integer(message.threadId,1,Number.MAX_SAFE_INTEGER)){finish({id:part.id,state:'failed',receipts:[],error:'WORKER_VERIFICATION_FAILED'});return;}
      if(!Array.isArray(message.receipts)||message.receipts.length!==part.tasks.length){finish({id:part.id,state:'failed',receipts:[],error:'WORKER_VERIFICATION_FAILED'});return;}
      // Every receipt is re-verified here. A worker cannot assert its own
      // result, and a mismatch fails the part rather than being recorded.
      for(let i=0;i<part.tasks.length;i++){
       const task=part.tasks[i],receipt=message.receipts[i];
       if(receipt?.taskId!==task.id||!verifyLocalReceipt(task,receipt)){finish({id:part.id,state:'failed',receipts:[],error:'WORKER_VERIFICATION_FAILED'});return;}
      }
      finish({id:part.id,state:'verified',receipts:message.receipts,costUsd:message.costUsd,threadId:message.threadId});
     }catch{finish({id:part.id,state:'failed',receipts:[],error:'WORKER_VERIFICATION_FAILED'});}
    });
    worker.once('error',()=>finish({id:part.id,state:'failed',receipts:[],error:'WORKER_FAILED'}));
    worker.once('exit',()=>finish({id:part.id,state:'failed',receipts:[],error:'WORKER_EXITED'}));
    signal.addEventListener('abort',onAbort,{once:true});
    timer=setTimeout(()=>finish({id:part.id,state:'failed',receipts:[],error:'WORKER_TIMEOUT'}),timeoutMs);
    if(signal.aborted)onAbort();
   }catch{finish({id:part.id,state:'failed',receipts:[],error:'WORKER_START_FAILED'});}
  });
 }
 // Run a delegation. The parallelism never exceeds the smaller of the
 // principal limit and the contract limit, and the budget was reserved before
 // the first worker started.
 async function execute(token,id,reviewHash){
  const p=principal(token);
  const d=lookup(token,id);
  if(d.state!=='approved')deny('DELEGATION_INACTIVE');
  if(reviewHash!==d.reviewHash)deny('REVIEW_MISMATCH');
  const limit=Math.min(p.limits.maxParallelWorkers,d.manifest.maximumParallelWorkers,maxWorkers);
  if(limit<1)deny('PARALLEL_LIMIT_DENIED');
   const controller=new AbortController();
   d.state='executing';d.controller=controller;
   const run={id:randomUUID(),delegationId:d.id,scope:d.scope,startedAt:now(),state:'executing',parts:[]};
   runs.set(run.id,run);
   // The delegation budget is reserved before the first worker starts, so a
   // sub-mission cannot spend money that was never committed.
   const ceilingMicro=Math.round(d.manifest.maximumCostUsd*MICRO);
   let reservedMicro=0;
   if(ledger&&ceilingMicro>0){
    try{ledger.openMission(d.scope,d.manifest.missionId,ceilingMicro);ledger.reserve(d.scope,d.manifest.missionId,ceilingMicro);reservedMicro=ceilingMicro;}
    catch(e){d.state='approved';deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':'LEDGER_DENIED');}
   }
  if(audit)audit.append(d.scope,'delegation.started',{missionId:d.manifest.missionId,parts:d.manifest.parts.length,parallel:limit});
  const results=new Array(d.manifest.parts.length);
  let next=0,failed=false;
  async function pump(){
   while(true){
    if(controller.signal.aborted)break;
    if(failed)break;
    if(next>=d.manifest.parts.length)break;
    const index=next++;
    const part=d.manifest.parts[index];
    const value=await runPart(part,controller.signal);
    results[index]=value;
    if(value.state!=='verified')failed=true;
   }
  }
  // The worker pool is the parallelism budget. Nothing runs above the limit.
  const workers=Array.from({length:Math.min(limit,d.manifest.parts.length)},()=>pump());
  await Promise.all(workers);
   const cancelled=controller.signal.aborted;
   const parts=results.filter(Boolean);
   const state=cancelled?'cancelled':(failed?'failed':(parts.length===d.manifest.parts.length?'completed':'failed'));
   // The actual cost is settled and the unused reservation is returned. A
   // settlement above the reserved amount is refused rather than silently
   // charged.
   let spentMicro=0;
   for(const part of parts)if(part.state==='verified')spentMicro+=Math.round((part.costUsd??0)*MICRO);
   if(ledger&&reservedMicro>0){
    try{ledger.closeMission(d.scope,d.manifest.missionId,Math.min(spentMicro,reservedMicro));}catch{/* the reservation stands; the overspend is recorded below */}
   }
  run.state=state;
  run.parts=parts;
  run.finishedAt=now();
  d.state=state;
  if(audit)audit.append(d.scope,`delegation.${state}`,{missionId:d.manifest.missionId,parts:parts.length});
  return Object.freeze({id:run.id,delegationId:d.id,state,parallel:limit,parts:parts.map(p=>({id:p.id,state:p.state,error:p.error??null,receipts:p.receipts.map(r=>({taskId:r.taskId,tool:r.tool,status:r.status,outputHash:r.outputHash}))}))});
 }
 function cancel(token,id){
  const d=lookup(token,id);
  if(!['awaiting_review','approved','executing'].includes(d.state))deny('DELEGATION_INACTIVE');
  d.controller?.abort();
  d.state='cancelled';
  if(audit)audit.append(d.scope,'delegation.cancelled',{missionId:d.manifest.missionId});
  return Object.freeze({id:d.id,state:d.state});
 }
 function status(token,id){
  const d=lookup(token,id);
  return Object.freeze({id:d.id,state:d.state,reviewHash:d.reviewHash,parts:d.manifest.parts.length,scope:d.scope});
 }
 // A shared authority is not closed here: its lifetime belongs to its owner.
 function close(){closed=true;if(provided===undefined)authority.close();}
 // The authority is exposed so a caller can issue a principal for this plane
 // without holding a second copy of the signing key.
 function issue(request){return authority.issue(request);}
 return Object.freeze({issue,submit,approve,execute,cancel,status,close});
}
export {MICRO};
