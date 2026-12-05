import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {constants,openSync,closeSync,readSync,fstatSync,lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectMedia} from './media-inspection.mjs';
import {createArtifactRuntime} from './artifact-runtime.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';
const MAX=1048576,TTL=300000;
const scope=Object.freeze({actor:'operator',tenant:'media-inspection'});
const repoRoot=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const sourceOK=s=>exact(s,['file','format'])&&filename(s.file)&&['bmp24','wav16'].includes(s.format)&&s.file.toLowerCase().endsWith(s.format==='bmp24'?'.bmp':'.wav');
function requestOK(q){return exact(q,['eventId','sources'])&&label(q.eventId)&&Array.isArray(q.sources)&&q.sources.length>=1&&q.sources.length<=3&&q.sources.every(sourceOK)&&new Set(q.sources.map(s=>s.file)).size===q.sources.length;}
function inside(a,b){const r=relative(a,b);return !r||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));}
function privateRoot(root){
 if(typeof process.getuid!=='function'||typeof constants.O_NOFOLLOW!=='number')deny('MEDIA_FILES_PLATFORM');
 if(typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root||realpathSync(root)!==root||inside(repoRoot,root)||inside(root,repoRoot))deny('MEDIA_FILES_ROOT');
 const s=lstatSync(root,{bigint:true});
 if(!s.isDirectory()||s.uid!==BigInt(process.getuid())||(s.mode&0o077n)!==0n)deny('MEDIA_FILES_PRIVATE_ROOT');
 return {dev:s.dev,ino:s.ino};
}
const identity=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.nlink,s.uid,s.mode];
function snapshot(root,anchor,source){
 if(!same(privateRoot(root),anchor))deny('MEDIA_FILES_ROOT_CHANGED');
 const path=join(root,source.file);let fd;
 try{
  const before=lstatSync(path,{bigint:true});
  if(!before.isFile()||before.nlink!==1n||before.uid!==BigInt(process.getuid())||before.size<1n||before.size>BigInt(MAX))deny('MEDIA_FILES_SOURCE_DENIED');
  fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const st=fstatSync(fd,{bigint:true});
  if(!same(identity(st),identity(before)))deny('MEDIA_FILES_SOURCE_CHANGED');
  const bytes=Buffer.alloc(Number(st.size)+1);let n=0;
  while(n<bytes.length){const k=readSync(fd,bytes,n,bytes.length-n,n);if(k===0)break;n+=k;}
  if(n!==Number(st.size)||!same(identity(st),identity(fstatSync(fd,{bigint:true})))||!same(identity(st),identity(lstatSync(path,{bigint:true})))||!same(privateRoot(root),anchor))deny('MEDIA_FILES_SOURCE_CHANGED');
  return bytes.subarray(0,n);
 }finally{if(fd!==undefined)closeSync(fd);}
}
const metadata=(s,b)=>({file:s.file,format:s.format,byteLength:b.length,contentHash:sha(b)});
function validManifest(m){
 return exact(m,['schema','scope','request','sources','createdAt','expiresAt'])&&m.schema==='eternyx-media-file-review-v1'&&same(m.scope,scope)&&requestOK(m.request)&&Array.isArray(m.sources)&&m.sources.length===m.request.sources.length&&m.sources.every((s,i)=>exact(s,['file','format','byteLength','contentHash'])&&s.file===m.request.sources[i].file&&s.format===m.request.sources[i].format&&Number.isInteger(s.byteLength)&&s.byteLength>=1&&s.byteLength<=MAX&&hex(s.contentHash))&&Number.isSafeInteger(m.createdAt)&&m.createdAt>=0&&m.createdAt<=Number.MAX_SAFE_INTEGER-TTL&&m.expiresAt===m.createdAt+TTL;
}
function reportFor(m,bytes){
 const reports=m.sources.map((s,i)=>{
  if(!same(metadata(m.request.sources[i],bytes[i]),s))deny('MEDIA_FILES_SOURCE_CHANGED');
  return {file:s.file,inspection:inspectMedia({format:s.format,base64:bytes[i].toString('base64')})};
 });
 const body={schema:'eternyx-media-file-result-v1',reviewHash:hash(m),reports,imageCount:reports.filter(r=>r.inspection.metrics.kind==='image').length,audioCount:reports.filter(r=>r.inspection.metrics.kind==='audio').length,semanticUnderstanding:false,networkUsed:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function verifyMediaFileRecord(record,root,eventId,reviewHash){
 if(!exact(record,['state','manifest','reviewHash','result'])||record.state!=='completed'||!label(eventId)||!hex(reviewHash)||!validManifest(record.manifest)||record.manifest.request.eventId!==eventId||record.reviewHash!==reviewHash||hash(record.manifest)!==reviewHash)deny('MEDIA_FILES_RECORD_DENIED');
 const anchor=privateRoot(root),bytes=record.manifest.request.sources.map(s=>snapshot(root,anchor,s));
 if(!same(record.result,reportFor(record.manifest,bytes)))deny('MEDIA_FILES_RESULT_DENIED');
 return {verified:true,eventId,reviewHash,resultHash:record.result.resultHash,matchingSourceBytes:true,authenticityVerified:false,executionProven:false,executionAuthorized:false};
}
export async function runMediaFileInspection({mode='locked',root,request,destination,review,clock=Date.now}={}){
 if(mode!=='local-rehearsal'||typeof review!=='function'||typeof clock!=='function')deny('MEDIA_FILES_LOCKED');
 if(!requestOK(request))deny('MEDIA_FILES_REQUEST');
 const q=structuredClone(request),anchor=privateRoot(root);
 let outputAnchor=null;
 if(destination!==undefined){
  if(!exact(destination,['root','file'])||typeof destination.file!=='string'||! /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(destination.file))deny('MEDIA_FILES_DESTINATION');
  outputAnchor=privateRoot(destination.root);
  if(inside(root,destination.root)||inside(destination.root,root)||same(anchor,outputAnchor))deny('MEDIA_FILES_DISTINCT_ROOTS');
  destination=structuredClone(destination);
 }
 let last=-1;
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)deny('MEDIA_FILES_CLOCK');last=t;return t;};
 const ask=(stage,v,verb)=>{const command=verb+' '+hash(v);return Promise.resolve(review(stage,terminalJson(v),command)).then(x=>x===command);};
 const intake={schema:'eternyx-media-file-intake-v1',scope,root,request:q,metadataReadsBytes:true};
 const start=now();
 if(!await ask('intake',intake,'INSPECT'))return {state:'cancelled',record:null,publication:null};
 if(now()>=start+TTL)deny('MEDIA_FILES_EXPIRED');
 const sources=q.sources.map(s=>metadata(s,snapshot(root,anchor,s)));
 const createdAt=now(),manifest={schema:'eternyx-media-file-review-v1',scope,request:q,sources,createdAt,expiresAt:createdAt+TTL};
 if(!await ask('analysis',manifest,'ANALYZE'))return {state:'cancelled',record:null,publication:null};
 if(now()>=manifest.expiresAt)deny('MEDIA_FILES_EXPIRED');
 const bytes=q.sources.map(s=>snapshot(root,anchor,s));
 const result=reportFor(manifest,bytes);
 if(now()>=manifest.expiresAt)deny('MEDIA_FILES_EXPIRED');
 const record={state:'completed',manifest,reviewHash:hash(manifest),result};
 let publication=null;
 if(destination!==undefined){
  if(!same(privateRoot(destination.root),outputAnchor))deny('MEDIA_FILES_ROOT_CHANGED');
  const artifact=createArtifactRuntime({mode,root:destination.root,scope,allowedFiles:[destination.file],maxRuns:1,clock:now});
  try{
   const p=artifact.prepare({eventId:q.eventId,file:destination.file,content:JSON.stringify(record)});
   const preview={schema:'eternyx-media-publication-v1',destination,artifact:p.manifest,artifactReviewHash:p.reviewHash};
   // The review binds both the content and the exact private destination.
   if(await ask('publication',preview,'PUBLISH')){
    if(!same(privateRoot(destination.root),outputAnchor))deny('MEDIA_FILES_ROOT_CHANGED');
    const done=artifact.execute({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
    publication={state:done.state,result:done.state==='completed'&&artifact.verifyReceipt(done.id,done.result)?done.result:null};
   }else artifact.cancel(p.id);
  }finally{artifact.close();}
 }
 return {state:'completed',record,publication};
}
