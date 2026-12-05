import {lstatSync,realpathSync,statSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openObjectiveQueue} from './objective-queue.mjs';

export const runtimeScope=Object.freeze({actor:'local-operator',tenant:'local-background'});
export const missionDemoScope=Object.freeze({actor:'local-operator',tenant:'local-mission-demo'});

function privateRuntimeDatabase(raw){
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
// Apply a restrictive creation mask only around synchronous SQLite initialization.
export function openPrivateRuntimeQueue(raw,clock=Date.now){
 const target=privateRuntimeDatabase(raw);
 const mask=process.platform==='win32'?null:process.umask(0o077);
 try{return openObjectiveQueue(target,{mode:'local-rehearsal',clock});}
 finally{if(mask!==null)process.umask(mask);}
}
