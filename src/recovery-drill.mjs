// Disaster-recovery drill across every durable local store.
//
// Each store is exercised the same way: a durable record is written and
// committed, a second process then starts an uncommitted change against the
// same file and is killed with SIGKILL. The drill reopens the store through
// its own module and asserts two things:
//
//   1. the committed record is still exactly as it was (durable state intact)
//   2. the torn change was rolled back (no partial write survived)
//
// The recovery time is the wall clock between the kill and the moment the
// store is readable and verified again.
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {RECOVERY_STORES} from './recovery-stores.mjs';
const CHILD=fileURLToPath(new URL('./recovery-crash-child.mjs',import.meta.url));
const deny=code=>{throw Error(code);};
const closeStore=store=>{try{store?.close?.();}catch{}};
function readProbe(file,probe){
 const db=new DatabaseSync(file,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 try{
  const row=db.prepare(probe).get();
  const values=Object.values(row??{});
  return values.length===1?values[0]:values;
 }finally{db.close();}
}
// Runs the torn write in a separate process and kills it without committing.
async function crash(file,sql){
 const child=spawn(process.execPath,[CHILD,file,sql],{stdio:['ignore','pipe','pipe']});
 let out='',err='';
 child.stdout.on('data',d=>{out+=d;});
 child.stderr.on('data',d=>{err+=d;});
 const ready=new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('RECOVERY_CRASH_TIMEOUT')),10000);
  child.on('error',e=>{clearTimeout(timer);reject(e);});
  child.on('exit',(code,signal)=>{clearTimeout(timer);reject(Error('RECOVERY_CRASH_EXIT:'+code+':'+signal));});
  const poll=()=>{
   if(out.includes('TORN')){clearTimeout(timer);resolve();return;}
   setTimeout(poll,10);
  };
  poll();
 });
 try{await ready;}catch(e){child.kill('SIGKILL');throw e;}
 child.kill('SIGKILL');
 const code=await new Promise(resolve=>child.on('exit',(c,s)=>resolve({code:c,signal:s})));
 if(code.signal!=='SIGKILL')deny('RECOVERY_CRASH_NOT_KILLED');
 if(err.includes('Error:')||err.includes('SQLITE_'))deny('RECOVERY_CRASH_STDERR');
}
export async function drillStore(adapter,{dir=mkdtempSync(join(tmpdir(),'eternyx-recovery-'))}={}){
 const file=join(dir,adapter.file);
 let store=null,expected=null,recovered=false;
 try{
  if(adapter.prepare)adapter.prepare(dir);
  store=adapter.open(file,adapter.options,dir);
  expected=await adapter.write(store);
  closeStore(store);store=null;
  const before=readProbe(file,adapter.torn.probe);
  await crash(file,adapter.torn.sql);
  const started=process.hrtime.bigint();
  store=adapter.open(file,adapter.options,dir);
  adapter.verify(store,expected);
  const after=readProbe(file,adapter.torn.probe);
  if(JSON.stringify(after)!==JSON.stringify(before))deny('RECOVERY_TORN_WRITE_SURVIVED');
  const recoveryMs=Number(process.hrtime.bigint()-started)/1e6;
  closeStore(store);store=null;
  recovered=true;
  return {name:adapter.name,recoveryMs,durable:JSON.stringify(before)};
 }finally{
  closeStore(store);
  try{rmSync(dir,{recursive:true,force:true});}catch{}
 }
}
export async function runRecoveryDrill({stores=RECOVERY_STORES}={}){
 const results=[];
 for(const adapter of stores)results.push(await drillStore(adapter));
 return results;
}
export {RECOVERY_STORES};
