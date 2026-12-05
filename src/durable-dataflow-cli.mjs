import {openSync,closeSync,fstatSync,lstatSync,readSync,constants} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {openDurableDataflow} from './durable-dataflow.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';
import {durableOperatorScope,runDurableOperator,verifyDurableRecord} from './durable-dataflow-operator.mjs';

function readJson(path,limit){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  if(!fstatSync(fd).isFile())throw Error('INVALID_FILE');
  const bytes=Buffer.alloc(limit+1);let offset=0;
  while(offset<bytes.length){
   const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;
  }
  if(offset>limit)throw Error('FILE_TOO_LARGE');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
 }finally{closeSync(fd);}
}
async function confirmation(manifest,command){
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
 try{
  process.stderr.write('Review exact durable operation:\n'+manifest+'\nType exactly: '+command+'\n');
  return await rl.question('Confirmation: ');
 }finally{rl.close();}
}
async function main(){
 const args=process.argv.slice(2);
 if(args.length===2&&args[0]==='--verify'){
  console.log(terminalJson(verifyDurableRecord(readJson(args[1],2*1024*1024))));return;
 }
 const [mode,path,action,...rest]=args;
 if(mode!=='--local-rehearsal'||!path||!isAbsolute(path))throw Error('USAGE');
 const counts={prepare:[2],list:[0,1],status:[0],inspect:[1],review:[1],execute:[1],cancel:[1],recover:[1],export:[1]};
 if(!Object.hasOwn(counts,action)||!counts[action].includes(rest.length))throw Error('USAGE');
 if(['execute','cancel','recover'].includes(action)&&(!process.stdin.isTTY||!process.stderr.isTTY))throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 // Do not create a database while trying to inspect a mistyped path.
 // Existing-store reads can update expiry and monotonic clock metadata.
 if(action!=='prepare'&&!lstatSync(path).isFile())throw Error('INVALID_DB');
 const plan=action==='prepare'?readJson(rest[1],65536):undefined;
 const store=openDurableDataflow(path,{mode:'local-rehearsal',scope:durableOperatorScope});
 try{
  const result=await runDurableOperator({mode:'local-rehearsal',store,action,eventId:rest[0],plan,
   state:action==='list'?rest[0]:undefined,review:confirmation});
  console.log(terminalJson(result));
  if(action==='execute'&&result.state!=='completed')process.exitCode=1;
 }finally{store.close();}
}
try{await main();}catch(e){
 const code=typeof e?.message==='string'&&/^[A-Z_]{1,80}$/.test(e.message)?e.message:'OPERATION_REFUSED';
 console.error('Durable dataflow: '+code);process.exitCode=1;
}
