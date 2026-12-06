import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { validateMission,verifyLocalReceipt } from './core.mjs';
import { createSentinel } from './sentinel.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const plain=t=>({id:t.id,tool:t.tool,input:t.input});
export function validateGraph(g){
 if(!exact(g,['objective','tasks'])||!Array.isArray(g.tasks)||g.tasks.length<1||g.tasks.length>8)deny('INVALID_GRAPH');
 if(!g.tasks.every(t=>exact(t,['id','tool','input','dependsOn'])&&Array.isArray(t.dependsOn)&&t.dependsOn.length<=7&&t.dependsOn.every(label)&&new Set(t.dependsOn).size===t.dependsOn.length))deny('INVALID_DEPENDENCIES');
 validateMission({objective:g.objective,tasks:g.tasks.map(plain)});
 const byId=new Map(g.tasks.map(t=>[t.id,t]));
 for(const t of g.tasks)for(const dep of t.dependsOn)if(dep===t.id||!byId.has(dep))deny('INVALID_DEPENDENCIES');
 const visiting=new Set(),done=new Set();
 function visit(id){
  if(visiting.has(id))deny('DEPENDENCY_CYCLE');
  if(done.has(id))return;
  visiting.add(id);for(const dep of byId.get(id).dependsOn)visit(dep);
  visiting.delete(id);done.add(id);
 }
 for(const t of g.tasks)visit(t.id);
 return true;
}
function runWorker(task,timeoutMs,signal){
 return new Promise((resolve,reject)=>{
  if(signal.aborted){reject(Error('CANCELLED'));return;}
  let w,timer,finished=false;
  function finish(error,value){
   if(finished)return;
   finished=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
   // Do not release the scheduler slot until the thread has exited.
   const cleanup=w?w.terminate():Promise.resolve();
   cleanup.then(()=>error?reject(Error(error)):resolve(value),()=>reject(Error('WORKER_CLEANUP_FAILED')));
  }
  function abort(){finish('CANCELLED');}
  try{
   w=new Worker(new URL('./graph-worker.mjs',import.meta.url),{
    workerData:task,execArgv:[],env:{},resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}
   });
   w.once('message',v=>{
    try{
     if(!exact(v,['receipt','threadId'])||!integer(v.threadId,1,Number.MAX_SAFE_INTEGER)||!verifyLocalReceipt(task,v.receipt))deny('WORKER_VERIFICATION_FAILED');
     finish(null,v);
    }catch{finish('WORKER_VERIFICATION_FAILED');}
   });
   w.once('error',()=>finish('WORKER_FAILED'));
   w.once('exit',()=>finish('WORKER_EXITED'));
   signal.addEventListener('abort',abort,{once:true});
   timer=setTimeout(()=>finish('WORKER_TIMEOUT'),timeoutMs);
   if(signal.aborted)abort();
  }catch{finish('WORKER_START_FAILED');}
 });
}
// Checkpoints are previously verified task receipts. Each one is re-verified
// against the reviewed task before it is trusted, so a tampered or stale
// checkpoint fails closed instead of being replayed as evidence.
export function validateCheckpoints(graph,checkpoints){
 if(checkpoints===null||checkpoints===undefined)return {};
 if(!exact(checkpoints,Object.keys(checkpoints))||Object.getPrototypeOf(checkpoints)!==Object.prototype)deny('INVALID_CHECKPOINT');
 const byId=new Map(graph.tasks.map(t=>[t.id,t]));
 for(const [id,value] of Object.entries(checkpoints)){
  const task=byId.get(id);
  if(!task||!exact(value,['receipt','threadId'])||!integer(value.threadId,1,Number.MAX_SAFE_INTEGER))deny('INVALID_CHECKPOINT');
  if(!verifyLocalReceipt(task,value.receipt))deny('INVALID_CHECKPOINT');
 }
 return structuredClone(checkpoints);
}
// Trusted local, single-use graph. Approval covers dependency ordering and
// exact inputs; Sentinel separately authorizes the complete tool manifest.
export function createGraphSession(graph,{context,maxParallel=2,timeoutMs=5000,clock=Date.now,checkpoints=null,onTaskVerified=null}={}){
 if(!integer(maxParallel,1,4)||!integer(timeoutMs,1,30000))deny('INVALID_WORKER_LIMIT');
 if(onTaskVerified!==null&&typeof onTaskVerified!=='function')deny('INVALID_WORKER_LIMIT');
 if(!exact(context,['actor','tenant','resource'])||!label(context.actor)||!label(context.tenant)||context.resource!=='local-compute')deny('INVALID_SCOPE');
 const owner=structuredClone(context),g=structuredClone(graph);
 validateGraph(g);
 const loaded=validateCheckpoints(g,checkpoints);
 const manifest={objective:g.objective,tasks:g.tasks.map(plain)};
 const reviewHash=hash(g),sentinel=createSentinel({clock}),controller=new AbortController();
 const records=new Map(g.tasks.map(t=>[t.id,{id:t.id,state:'pending',receipt:null,threadId:null,error:null}]));
 for(const [id,value] of Object.entries(loaded)){
  const r=records.get(id);r.state='verified';r.receipt=structuredClone(value.receipt);r.threadId=value.threadId;
 }
 let state='awaiting_review',grant=null,authorization=null,peakWorkers=0;
 const snapshot=()=>structuredClone({state,graph:g,reviewHash,authorization,peakWorkers,tasks:[...records.values()]});
 function approve(expectedHash,ttlMs=60000){
  if(state!=='awaiting_review')deny('INVALID_GRAPH_STATE');
  if(expectedHash!==reviewHash)deny('REVIEW_MISMATCH');
  grant=sentinel.approve(owner,manifest,ttlMs);state='approved';return snapshot();
 }
 function cancel(){
  if(!['awaiting_review','approved','executing'].includes(state))deny('INVALID_GRAPH_STATE');
  if(state==='approved'){
   try{sentinel.revoke(owner,grant.grantId);}catch(e){if(e.message!=='GRANT_EXPIRED')throw e;}
  }
  state='cancelled';controller.abort();
  for(const r of records.values())if(r.state==='pending')r.state='skipped';
  return snapshot();
 }
 async function execute(){
  if(state!=='approved')deny('INVALID_GRAPH_STATE');
  try{authorization=sentinel.consume(owner,grant.grantId,manifest);}
  catch(e){state='failed';for(const r of records.values()){r.state='skipped';r.error=e.message==='GRANT_EXPIRED'?'GRANT_EXPIRED':'AUTHORIZATION_FAILED';}return snapshot();}
  state='executing';
  const running=new Map();
  let failed=false;
  function start(t){
   const r=records.get(t.id);r.state='running';
    const promise=runWorker(plain(t),timeoutMs,controller.signal).then(async v=>{
     if(controller.signal.aborted){r.state='cancelled';return;}
     r.state='verified';r.receipt=v.receipt;r.threadId=v.threadId;
     // The checkpoint callback is awaited so a verified task is durable before
     // any dependent task is allowed to start.
     if(onTaskVerified){try{await onTaskVerified(t.id,v.receipt,v.threadId);}catch(e){r.state='failed';r.error=e.message;failed=true;}}
    },e=>{
    r.state=controller.signal.aborted?'cancelled':'failed';r.error=e.message;
    if(!controller.signal.aborted)failed=true;
   }).finally(()=>running.delete(t.id));
   running.set(t.id,promise);peakWorkers=Math.max(peakWorkers,running.size);
  }
  while(true){
   if(!failed&&!controller.signal.aborted){
    for(const t of g.tasks){
     if(running.size>=maxParallel)break;
     if(records.get(t.id).state==='pending'&&t.dependsOn.every(d=>records.get(d).state==='verified'))start(t);
    }
   }
   if(!running.size)break;
   await Promise.race(running.values());
  }
  for(const r of records.values())if(r.state==='pending')r.state='skipped';
  if(state!=='cancelled')state=[...records.values()].every(r=>r.state==='verified')?'completed':'failed';
  return snapshot();
 }
 return Object.freeze({snapshot,approve,cancel,execute});
}
