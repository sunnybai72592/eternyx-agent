import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {validateMission,verifyLocalReceipt} from './core.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const executable=fileURLToPath(new URL('./process-task-worker.mjs',import.meta.url));
function executeChild(task,timeoutMs,signal){
 return new Promise((resolve,reject)=>{
  let dir,child,timer,reason=null,stdout=[],bytes=0,stderrBytes=0,settled=false;
  const finish=(error,value)=>{
   if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
   try{if(dir)rmSync(dir,{recursive:true,force:true});}catch{error='PROCESS_CLEANUP_FAILED';}
   if(error)reject(Error(error));else resolve(value);
  };
  const stop=code=>{
   reason??=code;
   if(child?.pid&&!settled)child.kill('SIGKILL');
  };
  const abort=()=>stop('PROCESS_CANCELLED');
  if(signal.aborted){finish('PROCESS_CANCELLED');return;}
  try{
   dir=mkdtempSync(join(tmpdir(),'eternyx-process-'));
   child=spawn(process.execPath,['--max-old-space-size=32','--max-semi-space-size=4',executable],{cwd:dir,env:{},shell:false,stdio:['pipe','pipe','pipe'],windowsHide:true});
   child.stdout.on('data',chunk=>{
    bytes+=chunk.length;if(bytes>131072){stop('PROCESS_OUTPUT_LIMIT');return;}
    if(!reason)stdout.push(chunk);
   });
   child.stderr.on('data',chunk=>{stderrBytes+=chunk.length;if(stderrBytes>16384)stop('PROCESS_OUTPUT_LIMIT');});
   child.stdin.on('error',()=>stop('PROCESS_INPUT_FAILED'));
   child.once('error',()=>{reason??='PROCESS_START_FAILED';});
   // Only settle after the child and stdio close. No result from a failed
   // or cancelled execution; the capacity slot stays occupied until cleanup.
   child.once('close',(code,term)=>{
    if(reason||code!==0||term){finish(reason??'PROCESS_FAILED');return;}
    try{
     const v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(stdout)));
     if(!exact(v,['receipt'])||!verifyLocalReceipt(task,v.receipt))deny('PROCESS_VERIFICATION_FAILED');
     finish(null,v.receipt);
    }catch{finish('PROCESS_VERIFICATION_FAILED');}
   });
   timer=setTimeout(()=>stop('PROCESS_TIMEOUT'),timeoutMs);
   signal.addEventListener('abort',abort,{once:true});
   if(signal.aborted)abort();
   child.stdin.end(JSON.stringify(task));
  }catch{
   if(child){stop('PROCESS_START_FAILED');}else finish('PROCESS_START_FAILED');
  }
 });
}
// Trusted local caller only. No arbitrary commands, code or user paths.
// This is process separation, not an OS sandbox for untrusted software.
export function createProcessCompute({mode='locked',scope,clock=Date.now,timeoutMs=5000,maxRuns=16}={}){
 if(mode!=='local-rehearsal')deny('PROCESS_COMPUTE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||typeof clock!=='function'||!int(timeoutMs,1,30000)||!int(maxRuns,1,32))deny('INVALID_PROCESS_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();
 let active=false,last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const check=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('PROCESS_SCOPE_DENIED');};
 const view=r=>structuredClone(r.record);
 function get(ctx,id){check(ctx);const r=runs.get(id);if(!r)deny('PROCESS_RUN_DENIED');
  if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt)r.record.state='expired';return r;}
 function prepare(ctx,request){
  check(ctx);
  if(!exact(request,['eventId','task'])||!label(request.eventId))deny('INVALID_PROCESS_REQUEST');
  const copy=structuredClone(request.task);let encoded;
  try{encoded=JSON.stringify(copy);}catch{deny('INVALID_PROCESS_REQUEST');}
  if(typeof encoded!=='string'||Buffer.byteLength(encoded)>65536)deny('PROCESS_INPUT_LIMIT');
  const task=JSON.parse(encoded);if(!isDeepStrictEqual(task,copy))deny('INVALID_PROCESS_REQUEST');
  validateMission({objective:'Reviewed local subprocess task',tasks:[task]});
  const manifest={schema:'eternyx-process-review-v1',scope:{...owner},eventId:request.eventId,task,timeoutMs};
  const reviewHash=hash(manifest);
  if(events.has(request.eventId)){const r=get(ctx,events.get(request.eventId));if(r.record.reviewHash!==reviewHash)deny('PROCESS_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('PROCESS_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(record.id,{record,controller:null});events.set(request.eventId,record.id);return structuredClone(record);
 }
 async function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('INVALID_PROCESS_APPROVAL');
  const r=get(ctx,approval.id),v=r.record;
  if(v.state!=='awaiting_review')deny('PROCESS_RUN_INACTIVE');
  if(approval.reviewHash!==v.reviewHash||approval.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('PROCESS_APPROVAL_REQUIRED');
  if(active)deny('PROCESS_BUSY');
  active=true;v.state='running';r.controller=new AbortController();
  try{
   const receipt=await executeChild(v.manifest.task,timeoutMs,r.controller.signal);
   if(r.controller.signal.aborted){v.state='cancelled';return view(r);}
   const body={schema:'eternyx-process-receipt-v1',reviewHash:v.reviewHash,receipt};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch(e){
   v.state=r.controller.signal.aborted?'cancelled':'failed';
   v.error=['PROCESS_TIMEOUT','PROCESS_OUTPUT_LIMIT','PROCESS_VERIFICATION_FAILED','PROCESS_CLEANUP_FAILED','PROCESS_START_FAILED','PROCESS_INPUT_FAILED','PROCESS_FAILED'].includes(e.message)?e.message:'PROCESS_FAILED';
  }finally{r.controller=null;active=false;}
  return view(r);
 }
 function cancel(ctx,id){
  const r=get(ctx,id),v=r.record;
  if(v.state==='awaiting_review')v.state='cancelled';
  else if(v.state==='running'){v.state='cancelling';r.controller.abort();}
  else if(v.state!=='cancelling')deny('PROCESS_RUN_INACTIVE');
  return view(r);
 }
 function verify(ctx,id,result){
  const v=get(ctx,id).record;
  if(v.state!=='completed'||!exact(result,['schema','reviewHash','receipt','resultHash'])||result.schema!=='eternyx-process-receipt-v1'||result.reviewHash!==v.reviewHash)return false;
  const {resultHash,...body}=result;
  return verifyLocalReceipt(v.manifest.task,result.receipt)&&hash(body)===resultHash&&isDeepStrictEqual(result,v.result);
 }
 return Object.freeze({prepare,execute,cancel,inspect:(ctx,id)=>view(get(ctx,id)),verify,status:ctx=>{check(ctx);return {active,retained:runs.size,maxRuns};}});
}
