import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {runDataflowOperator,verifyOperatorRecord} from './native-dataflow-operator.mjs';

function readJson(path,limit){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0));
 try{
  if(!fstatSync(fd).isFile())throw Error('INVALID_FILE');
  const bytes=Buffer.alloc(limit+1);let offset=0;
  while(offset<bytes.length){
   const n=readSync(fd,bytes,offset,bytes.length-offset,null);
   if(!n)break;
   offset+=n;
  }
  if(offset>limit)throw Error('FILE_TOO_LARGE');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
 }finally{closeSync(fd);}
}
async function main(){
 const [mode,path,...extra]=process.argv.slice(2);
 if(extra.length||!path||!['--local-rehearsal','--verify'].includes(mode))throw Error('USAGE');
 if(mode==='--verify'){
  console.log(JSON.stringify(verifyOperatorRecord(readJson(path,2*1024*1024)),null,2));return;
 }
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 const plan=readJson(path,65536);
 const result=await runDataflowOperator({mode:'local-rehearsal',plan,review:async (manifest,command)=>{
  const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
  try{
   process.stderr.write('Review exact scoped dataflow manifest:\n'+manifest+'\nType exactly: '+command+'\n');
   return await rl.question('Approval: ');
  }finally{rl.close();}
 }});
 if(result.state!=='completed'){process.stderr.write('No completed result: '+result.state+'\n');process.exitCode=1;return;}
 console.log(JSON.stringify(result.record,null,2));
}
try{await main();}catch{
 console.error('Dataflow refused or failed. Use --local-rehearsal plan.json with an interactive terminal, or --verify record.json.');
 process.exitCode=1;
}
