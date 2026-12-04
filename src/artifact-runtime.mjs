import {constants,lstatSync,realpathSync,openSync,closeSync,writeSync,readSync,fstatSync,fsyncSync,linkSync,unlinkSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.(txt|md|json|csv)$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const digest=v=>sha(JSON.stringify(v));
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
// Trusted private POSIX directory; never a hostile-writer sandbox.
export function createArtifactRuntime({mode='locked',root,scope,allowedFiles=[],maxBytes=65536,maxRuns=16,clock=Date.now}={}){
 if(mode!=='local-rehearsal')deny('ARTIFACT_LOCKED');
 if(typeof process.getuid!=='function'||typeof constants.O_NOFOLLOW!=='number')deny('ARTIFACT_PLATFORM_UNSUPPORTED');
 if(typeof root!=='string'||!root||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(allowedFiles)||allowedFiles.length<1||allowedFiles.length>16||!allowedFiles.every(filename)||new Set(allowedFiles).size!==allowedFiles.length||!int(maxBytes,1,65536)||!int(maxRuns,1,32)||typeof clock!=='function')deny('INVALID_ARTIFACT_CONFIG');
 const dir=resolve(root),owner=structuredClone(scope),allowed=new Set(allowedFiles),runs=new Map(),events=new Map();
 const privateRoot=s=>s.isDirectory()&&s.uid===BigInt(process.getuid())&&(s.mode&0o077n)===0n;
 let anchor;
 try{anchor=lstatSync(dir,{bigint:true});if(!privateRoot(anchor)||realpathSync(dir)!==dir)throw Error();}catch{deny('ARTIFACT_ROOT_DENIED');}
 let last=-1,closed=false;
 function checkRoot(){const s=lstatSync(dir,{bigint:true});if(!privateRoot(s)||!same(s,anchor)||realpathSync(dir)!==dir)deny('ARTIFACT_ROOT_CHANGED');}
 function checkOpen(){if(closed)deny('ARTIFACT_CLOSED');}
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 function absent(path){try{lstatSync(path);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}}
 function contentOK(s){return typeof s==='string'&&s.length<=maxBytes&&s.isWellFormed()&&!s.includes('\0')&&Buffer.byteLength(s)<=maxBytes;}
 function view(r){return structuredClone(r);}
 function get(id){checkOpen();const r=runs.get(id);if(!r)deny('ARTIFACT_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;}
 function prepare(req){
  checkOpen();
  if(!exact(req,['eventId','file','content'])||!label(req.eventId)||!filename(req.file)||!contentOK(req.content))deny('INVALID_ARTIFACT_REQUEST');
  if(!allowed.has(req.file))deny('ARTIFACT_RESOURCE_DENIED');
  const manifest={schema:'eternyx-artifact-review-v1',scope:owner,eventId:req.eventId,file:req.file,operation:'create-only',content:req.content,bytes:Buffer.byteLength(req.content),sha256:sha(req.content)};
  const reviewHash=digest(manifest);
  if(events.has(req.eventId)){const r=get(events.get(req.eventId));if(r.reviewHash!==reviewHash)deny('ARTIFACT_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('ARTIFACT_CAPACITY');
  checkRoot();if(!absent(join(dir,req.file)))deny('ARTIFACT_EXISTS');
  const t=now(),r={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null,error:null};
  runs.set(r.id,r);events.set(req.eventId,r.id);return view(r);
 }
 function receiptFor(r){const m=r.manifest,body={schema:'eternyx-artifact-receipt-v1',reviewHash:r.reviewHash,file:m.file,bytes:m.bytes,sha256:m.sha256,operation:'created',overwritten:false,networkUsed:false};return {...body,resultHash:digest(body)};}
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('INVALID_ARTIFACT_APPROVAL');
  const r=get(req.id),m=r.manifest;
  if(r.state!=='awaiting_review'||!allowed.has(m.file))deny('ARTIFACT_RUN_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash||digest(m)!==r.reviewHash)deny('ARTIFACT_APPROVAL_REQUIRED');
  r.state='running';
  const destination=join(dir,m.file),stage=join(dir,'.eternyx-'+randomUUID()+'.stage');
  let fd,created=false,published=false,stageIdentity=null;
  try{
   checkRoot();if(!absent(destination))deny('ARTIFACT_EXISTS');
   fd=openSync(stage,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
   created=true;stageIdentity=fstatSync(fd,{bigint:true});
   const data=Buffer.from(m.content,'utf8');
   let offset=0;while(offset<data.length){const n=writeSync(fd,data,offset,data.length-offset,offset);if(n<=0)deny('ARTIFACT_WRITE_FAILED');offset+=n;}
   fsyncSync(fd);
   const readback=Buffer.alloc(data.length+1);let total=0;
   while(total<readback.length){const n=readSync(fd,readback,total,readback.length-total,total);if(n===0)break;total+=n;}
   const verified=fstatSync(fd,{bigint:true});
   if(total!==m.bytes||sha(readback.subarray(0,total))!==m.sha256||!same(verified,stageIdentity)||!verified.isFile()||verified.nlink!==1n||verified.size!==BigInt(m.bytes)||!same(lstatSync(stage,{bigint:true}),verified))deny('ARTIFACT_WRITE_VERIFICATION_FAILED');
   checkRoot();if(now()>=r.expiresAt)deny('ARTIFACT_EXPIRED');
   // Atomic no-replace publication on the same filesystem. EEXIST never
   // overwrites a destination, even if it appeared after preparation.
   linkSync(stage,destination);published=true;
   const visible=lstatSync(destination,{bigint:true});
   if(!visible.isFile()||!same(visible,verified)||visible.size!==BigInt(m.bytes))deny('ARTIFACT_PUBLISH_VERIFICATION_FAILED');
   checkRoot();
   r.result=receiptFor(r);r.state='completed';
  }catch(e){
   r.state=published?'uncertain':'failed';r.error=published?'ARTIFACT_PUBLICATION_UNCERTAIN':e.code==='EEXIST'||e.message==='ARTIFACT_EXISTS'?'ARTIFACT_EXISTS':'ARTIFACT_WRITE_DENIED';r.result=null;
  }finally{
   let cleanupFailed=false;
   if(fd!==undefined){try{closeSync(fd);}catch{cleanupFailed=true;}}
   if(created){try{checkRoot();const s=lstatSync(stage,{bigint:true});if(!stageIdentity||!same(s,stageIdentity))throw Error();unlinkSync(stage);}catch{cleanupFailed=true;}}
   if(cleanupFailed){r.state='uncertain';r.error='ARTIFACT_CLEANUP_UNCERTAIN';r.result=null;}
  }
  return view(r);
 }
 function verifyReceipt(id,receipt){const r=get(id);return r.state==='completed'&&isDeepStrictEqual(receipt,receiptFor(r));}
 function cancel(id){const r=get(id);if(r.state!=='awaiting_review')deny('ARTIFACT_RUN_INACTIVE');r.state='cancelled';return view(r);}
 function revoke(name){checkOpen();if(!allowed.delete(name))deny('ARTIFACT_RESOURCE_DENIED');for(const r of runs.values())if(r.manifest.file===name&&r.state==='awaiting_review')r.state='revoked';}
 function close(){closed=true;allowed.clear();runs.clear();events.clear();}
 return Object.freeze({prepare,execute,verifyReceipt,inspect:id=>view(get(id)),cancel,revoke,close});
}
