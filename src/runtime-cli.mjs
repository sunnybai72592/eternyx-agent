import {closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync,statSync,constants} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {openObjectiveQueue} from './objective-queue.mjs';

const owner={actor:'local-operator',tenant:'local-background'};
const usage='Usage: npm run runtime -- submit <request.json> | inspect <id> | list | approve <id> | cancel <id> | recover | run --once | run --watch';
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const say=value=>console.log(JSON.stringify(value));
const brief=entry=>({id:entry.id,state:entry.state,priority:entry.manifest.priority,expiresAt:entry.expiresAt,error:entry.error,
 verifiedTasks:entry.result?.tasks.length??0,resultHash:entry.result?.resultHash??null});

function privateDatabase(raw){
 if(!raw||!isAbsolute(raw)||raw.includes('\0'))throw Error('INVALID_RUNTIME_QUEUE_PATH');
 const parent=realpathSync(dirname(raw)), target=join(parent,basename(raw));
 const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
 const inside=relative(root,target);
 if(!inside||(!isAbsolute(inside)&&inside!=='..'&&!inside.startsWith('..'+sep)))throw Error('RUNTIME_QUEUE_INSIDE_REPOSITORY');
 const posix=process.platform!=='win32', directory=statSync(parent);
 if(!directory.isDirectory()||(posix&&(directory.uid!==process.getuid()||(directory.mode&0o077)!==0)))throw Error('RUNTIME_QUEUE_DIRECTORY_NOT_PRIVATE');
 try{
  const file=lstatSync(target);
  if(!file.isFile()||file.nlink!==1||(posix&&(file.uid!==process.getuid()||(file.mode&0o077)!==0)))throw Error('RUNTIME_QUEUE_FILE_NOT_PRIVATE');
 }catch(e){if(e.code!=='ENOENT')throw e;}
 return target;
}
function readRequest(path){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  const file=fstatSync(fd);
  if(!file.isFile()||file.size>65536)throw Error('RUNTIME_REQUEST_LIMIT');
  const bytes=Buffer.alloc(65537);
  let used=0;
  while(used<bytes.length){
   const n=readSync(fd,bytes,used,bytes.length-used,null);
   if(n===0)break;
   used+=n;
  }
  if(used>65536)throw Error('RUNTIME_REQUEST_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
 }finally{closeSync(fd);}
}
async function typed(){
 let value='';
 for await(const chunk of process.stdin){
  const next=chunk.toString('utf8'), end=next.indexOf('\n');
  value+=end===-1?next:next.slice(0,end);
  if(value.length>128)throw Error('RUNTIME_CONFIRMATION_DENIED');
  if(end!==-1)break;
 }
 return value.replace(/\r$/,'');
}
async function worker(q,watch){
 if(!watch){
  const entry=await q.dispatchNext();
  say(entry?brief(entry):{state:'idle'});
  return;
 }
 let stop=false;
 const wake=new AbortController();
 const halt=()=>{stop=true;wake.abort();};
 process.on('SIGINT',halt);process.on('SIGTERM',halt);
 try{
  say({state:'watching',scope:owner.tenant,externalActions:false});
  while(!stop){
   const result=await q.dispatchNext();
   if(result)say(brief(result));
   if(stop)break;
   if(!result){
    try{await delay(1000,undefined,{signal:wake.signal});}
    catch(e){if(e.name!=='AbortError')throw e;}
   }
  }
  say({state:'stopped'});
 }finally{process.off('SIGINT',halt);process.off('SIGTERM',halt);}
}
async function command([name,arg,...extra]){
 if((!name||name==='--help')&&arg===undefined){console.log(usage);return;}
 const withId=['inspect','approve','cancel'].includes(name);
 if(extra.length||(!withId&&name!=='submit'&&name!=='run'&&!['list','recover'].includes(name))||
    (withId&&!idPattern.test(arg??''))||(name==='submit'&&!arg)||
    (name==='run'&&!['--once','--watch'].includes(arg))||
    (['list','recover'].includes(name)&&arg!==undefined))throw Error('INVALID_RUNTIME_COMMAND');
 if(process.platform!=='win32')process.umask(0o077);
 const path=privateDatabase(process.env.ETERNYX_RUNTIME_QUEUE_PATH);
 const store=openObjectiveQueue(path,{mode:'local-rehearsal'});
 try{
  const q=store.scope(owner);
  if(name==='submit')say(q.submit(readRequest(arg)));
  if(name==='inspect')say(q.inspect(arg));
  if(name==='list')say(q.list().map(brief));
  if(name==='approve'){
   const review=q.inspect(arg);
   if(review.state!=='awaiting_review')throw Error('OBJECTIVE_INACTIVE');
   say(review);
   console.error('Inspect the exact graph above. To approve its local execution, type APPROVE '+review.reviewHash);
   const confirmation=await typed();
   say(brief(q.approve({id:arg,reviewHash:review.reviewHash,confirmation})));
  }
  if(name==='cancel'){
   const review=q.inspect(arg);
   const result=review.state==='running'?q.requestCancellation(arg):q.cancel(arg);
   say(brief(result));
  }
  if(name==='recover'){
   console.error('Type MARK_EXPIRED_CLAIMS_INTERRUPTED to mark stale claims interrupted. Nothing will rerun.');
   if(await typed()!=='MARK_EXPIRED_CLAIMS_INTERRUPTED')throw Error('RUNTIME_CONFIRMATION_DENIED');
   say(q.recoverExpired());
  }
  if(name==='run')await worker(q,arg==='--watch');
 }finally{store.close();}
}

try{await command(process.argv.slice(2));}
catch(e){
 // Do not print local paths, input, or stack traces in operator/server logs.
 const code=typeof e.message==='string'&&/^[A-Z][A-Z0-9_]{2,80}$/.test(e.message)?e.message:'RUNTIME_COMMAND_FAILED';
 console.error(code);process.exitCode=1;
}
