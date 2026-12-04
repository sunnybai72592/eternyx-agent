import {constants,openSync,closeSync,readSync,fstatSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const sha=v=>createHash('sha256').update(v).digest('hex');
const digest=v=>sha(JSON.stringify(v));
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const sameState=(a,b)=>sameFile(a,b)&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
// Local trusted operator boundary. Dedicated directory and trusted ancestors
// are required. This is NOT a sandbox for hostile local filesystem writers.
export function createLocalFileRuntime({mode='locked',root,scope,allowedFiles=[],maxBytes=65536,maxRuns=16,clock=Date.now}={}){
 if(mode!=='local-rehearsal')deny('FILE_RUNTIME_LOCKED');
 if(process.platform==='win32'||typeof constants.O_NOFOLLOW!=='number'||typeof constants.O_NONBLOCK!=='number')deny('FILE_PLATFORM_UNSUPPORTED');
 if(typeof root!=='string'||!root||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(allowedFiles)||allowedFiles.length<1||allowedFiles.length>16||!allowedFiles.every(filename)||new Set(allowedFiles).size!==allowedFiles.length||!integer(maxBytes,1,65536)||!integer(maxRuns,1,32)||typeof clock!=='function')deny('INVALID_FILE_RUNTIME_CONFIG');
 const dir=resolve(root),owner=structuredClone(scope),allowed=new Set(allowedFiles),runs=new Map(),events=new Map();
 let anchor;
 try{anchor=lstatSync(dir,{bigint:true});if(!anchor.isDirectory()||realpathSync(dir)!==dir)throw Error();}catch{deny('FILE_ROOT_DENIED');}
 let closed=false,last=-1;
 function checkOpen(){if(closed)deny('FILE_RUNTIME_CLOSED');}
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 function checkRoot(){
  const current=lstatSync(dir,{bigint:true});
  if(!current.isDirectory()||!sameFile(anchor,current)||realpathSync(dir)!==dir)deny('FILE_ROOT_CHANGED');
 }
 function snapshot(name){
  if(!allowed.has(name))deny('FILE_RESOURCE_DENIED');
  let fd;
  try{
   checkRoot();
   const path=join(dir,name),beforePath=lstatSync(path,{bigint:true});
   if(!beforePath.isFile()||beforePath.nlink!==1n||beforePath.size>BigInt(maxBytes))throw Error();
   fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   const before=fstatSync(fd,{bigint:true});
   if(!before.isFile()||before.nlink!==1n||!sameState(beforePath,before)||before.size>BigInt(maxBytes))throw Error();
   const buffer=Buffer.alloc(maxBytes+1);
   let total=0;
   while(total<buffer.length){
    const n=readSync(fd,buffer,total,buffer.length-total,total);
    if(n===0)break;
    total+=n;
   }
   const after=fstatSync(fd,{bigint:true}),afterPath=lstatSync(path,{bigint:true});
   checkRoot();
   if(total>maxBytes||BigInt(total)!==before.size||!sameState(before,after)||!sameState(after,afterPath))throw Error();
   const data=buffer.subarray(0,total);
   const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);
   if(content.includes('\0'))throw Error();
   return {content,bytes:total,sha256:sha(data)};
  }catch{deny('FILE_READ_DENIED');}
  finally{if(fd!==undefined)closeSync(fd);}
 }
 const view=r=>structuredClone(r);
 function get(id){checkOpen();const r=runs.get(id);if(!r)deny('FILE_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;}
 function prepare(req){
  checkOpen();
  if(!exact(req,['eventId','file'])||!label(req.eventId)||!filename(req.file))deny('INVALID_FILE_REQUEST');
  if(!allowed.has(req.file))deny('FILE_RESOURCE_DENIED');
  if(events.has(req.eventId)){const r=get(events.get(req.eventId));if(r.manifest.file!==req.file)deny('FILE_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('FILE_RUN_CAPACITY');
  const t=now(),{bytes,sha256}=snapshot(req.file);
  const manifest={schema:'eternyx-file-review-v1',scope:owner,eventId:req.eventId,file:req.file,operation:'read-utf8',bytes,sha256};
  const r={id:randomUUID(),manifest,reviewHash:digest(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null,error:null};
  runs.set(r.id,r);events.set(req.eventId,r.id);return view(r);
 }
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('INVALID_FILE_APPROVAL');
  const r=get(req.id);
  if(r.state!=='awaiting_review'||!allowed.has(r.manifest.file))deny('FILE_RUN_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash||digest(r.manifest)!==r.reviewHash)deny('FILE_APPROVAL_REQUIRED');
  r.state='running';
  try{
   const data=snapshot(r.manifest.file);
   if(data.bytes!==r.manifest.bytes||data.sha256!==r.manifest.sha256){r.state='failed';r.error='FILE_CHANGED';return view(r);}
   if(now()>=r.expiresAt)deny('FILE_EXPIRED');
   const body={schema:'eternyx-file-receipt-v1',reviewHash:r.reviewHash,...data,readOnly:true,networkUsed:false};
   r.result={...body,resultHash:digest(body)};r.state='completed';
  }catch{r.state='failed';r.error='FILE_READ_DENIED';}
  return view(r);
 }
 function verifyReceipt(id,receipt){
  const r=get(id);
  if(r.state!=='completed'||!exact(receipt,['schema','reviewHash','content','bytes','sha256','readOnly','networkUsed','resultHash'])||typeof receipt.content!=='string'||!receipt.content.isWellFormed()||receipt.content.includes('\0')||receipt.content.length>maxBytes)return false;
  const bytes=Buffer.from(receipt.content,'utf8'),m=r.manifest;
  const body={schema:'eternyx-file-receipt-v1',reviewHash:r.reviewHash,content:receipt.content,bytes:bytes.length,sha256:sha(bytes),readOnly:true,networkUsed:false};
  return bytes.length===m.bytes&&body.sha256===m.sha256&&receipt.schema===body.schema&&receipt.reviewHash===body.reviewHash&&receipt.bytes===body.bytes&&receipt.sha256===body.sha256&&receipt.readOnly===true&&receipt.networkUsed===false&&receipt.resultHash===digest(body);
 }
 function cancel(id){const r=get(id);if(r.state!=='awaiting_review')deny('FILE_RUN_INACTIVE');r.state='cancelled';return view(r);}
 function revoke(name){checkOpen();if(!allowed.delete(name))deny('FILE_RESOURCE_DENIED');for(const r of runs.values())if(r.manifest.file===name&&r.state==='awaiting_review')r.state='revoked';}
 function close(){closed=true;runs.clear();events.clear();allowed.clear();}
 return Object.freeze({prepare,execute,inspect:id=>view(get(id)),verifyReceipt,cancel,revoke,close});
}
