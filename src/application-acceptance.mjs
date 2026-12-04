import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const text=(v,max)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&v.trim().length>0&&Buffer.byteLength(v)<=max;
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const digest=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>digest(JSON.stringify(v));
const escape=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const template=readFileSync(new URL('./application-server-template.mjs',import.meta.url),'utf8');
function specCopy(s){
 if(!exact(s,['title','items'])||!text(s.title,120)||!Array.isArray(s.items)||s.items.length<1||s.items.length>32)deny('INVALID_APP_SPEC');
 const items=[],ids=new Set();
 for(const item of s.items){
  if(!exact(item,['id','label','quantity'])||!label(item.id)||ids.has(item.id)||!text(item.label,200)||!int(item.quantity,0,1000000))deny('INVALID_APP_SPEC');
  ids.add(item.id);items.push({id:item.id,label:item.label,quantity:item.quantity});
 }
 return {title:s.title,items};
}
function build(spec){
 const rows=spec.items.map(i=>'<tr><td>'+escape(i.id)+'</td><td>'+escape(i.label)+'</td><td>'+i.quantity+'</td></tr>').join('');
 return {'index.html':'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+escape(spec.title)+'</title></head><body><main><h1>'+escape(spec.title)+'</h1><table><caption>Inventory items</caption><thead><tr><th scope="col">ID</th><th scope="col">Item</th><th scope="col">Quantity</th></tr></thead><tbody>'+rows+'</tbody></table></main></body></html>','data.json':JSON.stringify({items:spec.items}),'server.mjs':template};
}
function artifacts(files){return Object.entries(files).map(([name,body])=>({name,bytes:Buffer.byteLength(body),sha256:digest(body)}));}
async function accept(files,signal){
 let dir,child,closed,portTimer,onAbort;
 try{
  if(signal.aborted)deny('APP_CANCELLED');
  dir=mkdtempSync(join(tmpdir(),'eternyx-app-'));
  for(const [name,body] of Object.entries(files)){
   const path=join(dir,name);writeFileSync(path,body,{flag:'wx',mode:0o600});
   if(digest(readFileSync(path))!==digest(body))deny('APP_BUILD_MISMATCH');
  }
  child=spawn(process.execPath,['--max-old-space-size=32',join(dir,'server.mjs')],{cwd:dir,env:{},shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let exited=false;
  closed=new Promise(resolve=>{child.once('close',()=>{exited=true;resolve();});});
  // Always consume the streams; bound the startup protocol and error output.
  let errBytes=0;
  child.stderr.on('data',chunk=>{errBytes+=chunk.length;if(errBytes>16384)child.kill('SIGKILL');});
  onAbort=()=>{if(!exited)child.kill('SIGKILL');};
  signal.addEventListener('abort',onAbort,{once:true});
  if(signal.aborted)onAbort();
  const port=await new Promise((resolve,reject)=>{
   let raw='',settled=false,total=0;
   function done(err,value){if(settled)return;settled=true;clearTimeout(portTimer);if(err)reject(Error(err));else resolve(value);}
   portTimer=setTimeout(()=>done('APP_START_TIMEOUT'),5000);
   child.once('error',()=>done('APP_START_FAILED'));
   child.once('close',()=>done('APP_START_FAILED'));
   child.stdout.on('data',chunk=>{
    total+=chunk.length;if(total>1024){child.kill('SIGKILL');done('APP_START_FAILED');return;}
    if(settled)return;raw+=chunk.toString('utf8');
    if(!raw.includes('\n'))return;
    try{const v=JSON.parse(raw.trim());if(!exact(v,['port'])||!int(v.port,1,65535))deny('APP_START_FAILED');done(null,v.port);}
    catch{done('APP_START_FAILED');}
   });
  });
  const origin='http://127.0.0.1:'+port;
  async function check(path,method,status,body,type){
   const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
   if(response.status!==status||response.headers.get('content-type')!==type||response.headers.get('x-content-type-options')!=='nosniff'||response.headers.get('content-security-policy')!=="default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")deny('APP_HTTP_MISMATCH');
   const reader=response.body.getReader();let count=0;const chunks=[];
   try{while(true){const {done,value}=await reader.read();if(done)break;count+=value.byteLength;if(count>65536)deny('APP_HTTP_LIMIT');chunks.push(value);}}
   finally{await reader.cancel().catch(()=>{});}
   if(!Buffer.concat(chunks).equals(Buffer.from(body)))deny('APP_HTTP_MISMATCH');
   return {path,method,status,sha256:digest(body)};
  }
  const checks=[];
  checks.push(await check('/','GET',200,files['index.html'],'text/html; charset=utf-8'));
  checks.push(await check('/api/items','GET',200,files['data.json'],'application/json; charset=utf-8'));
  checks.push(await check('/missing','GET',404,'Not found','text/plain'));
  checks.push(await check('/api/items','POST',405,'Method denied','text/plain'));
  checks.push(await check('/data.json','GET',404,'Not found','text/plain'));
  return checks;
 }finally{
  clearTimeout(portTimer);
  if(onAbort)signal.removeEventListener('abort',onAbort);
  // Only the fixed bundled server is launched; it never spawns descendants.
  if(child){child.kill('SIGKILL');await closed;}
  if(dir)rmSync(dir,{recursive:true,force:true});
 }
}
export function createApplicationAcceptance({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('APP_RUNTIME_LOCKED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))deny('INVALID_APP_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let active=false,last=-1;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;};
 const check=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('APP_SCOPE_DENIED');};
 const view=r=>structuredClone(r.record);
 function get(ctx,id){check(ctx);const r=runs.get(id);if(!r)deny('APP_RUN_DENIED');if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt)r.record.state='expired';return r;}
 function prepare(ctx,request){
  check(ctx);if(!exact(request,['eventId','spec'])||!label(request.eventId))deny('INVALID_APP_REQUEST');
  const spec=specCopy(request.spec),files=build(spec);
  const manifest={schema:'eternyx-app-review-v1',scope:{...owner},eventId:request.eventId,spec,artifacts:artifacts(files)};
  const reviewHash=hash(manifest);
  if(events.has(request.eventId)){const r=get(ctx,events.get(request.eventId));if(r.record.reviewHash!==reviewHash)deny('APP_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('APP_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(record.id,{record,controller:null});events.set(request.eventId,record.id);return structuredClone(record);
 }
 async function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('INVALID_APP_APPROVAL');
  const r=get(ctx,approval.id),v=r.record;
  if(v.state!=='awaiting_review')deny('APP_RUN_INACTIVE');
  if(approval.reviewHash!==v.reviewHash||approval.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('APP_APPROVAL_REQUIRED');
  if(active)deny('APP_BUSY');
  const files=build(v.manifest.spec);
  if(!isDeepStrictEqual(artifacts(files),v.manifest.artifacts))deny('APP_BUILD_MISMATCH');
  active=true;v.state='running';r.controller=new AbortController();
  try{
   const checks=await accept(files,AbortSignal.any([r.controller.signal,AbortSignal.timeout(20000)]));
   if(r.controller.signal.aborted){v.state='cancelled';return view(r);}
   const body={schema:'eternyx-app-acceptance-v1',reviewHash:v.reviewHash,artifacts:v.manifest.artifacts,checks,externalActions:false};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch(e){v.state=r.controller.signal.aborted?'cancelled':'failed';v.error=['APP_START_TIMEOUT','APP_START_FAILED','APP_HTTP_MISMATCH','APP_HTTP_LIMIT','APP_BUILD_MISMATCH'].includes(e.message)?e.message:'APP_ACCEPTANCE_FAILED';}
  finally{active=false;r.controller=null;}
  return view(r);
 }
 function cancel(ctx,id){const r=get(ctx,id),v=r.record;if(v.state==='awaiting_review')v.state='cancelled';else if(v.state==='running'){v.state='cancelling';r.controller.abort();}else if(v.state!=='cancelling')deny('APP_RUN_INACTIVE');return view(r);}
 function verify(ctx,id,result){const v=get(ctx,id).record;if(v.state!=='completed'||!isDeepStrictEqual(result,v.result))return false;const {resultHash,...body}=result;return resultHash===hash(body)&&isDeepStrictEqual(artifacts(build(v.manifest.spec)),body.artifacts);}
 return Object.freeze({prepare,execute,cancel,inspect:(ctx,id)=>view(get(ctx,id)),verify,status:ctx=>{check(ctx);return {active,retained:runs.size};}});
}
