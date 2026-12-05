import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {terminalJson} from './native-dataflow-operator.mjs';
import {runFileAnalysisOperator,verifyFileAnalysisRecord} from './file-analysis-operator.mjs';
function readJson(path,limit){
 if(typeof constants.O_NOFOLLOW!=='number')throw Error('PLATFORM_UNSUPPORTED');
 const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
 try{
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||stat.size>limit)throw Error('INVALID_INPUT_FILE');
  const bytes=Buffer.alloc(limit+1);let offset=0;
  while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;}
  if(offset>limit)throw Error('INPUT_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
 }finally{closeSync(fd);}
}
async function main(){
 const args=process.argv.slice(2);
 if(args.length===3&&args[0]==='--verify'){
  if(!/^[a-f0-9]{64}$/.test(args[1]))throw Error('INVALID_REVIEW_HASH');
  console.log(terminalJson(verifyFileAnalysisRecord(readJson(args[2],2*1024*1024),args[1])));return;
 }
 if(![3,4].includes(args.length)||args[0]!=='--local-rehearsal')throw Error('USAGE');
 if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('INTERACTIVE_APPROVAL_REQUIRED');
 const request=readJson(args[2],16384);
 const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
 try{
  const result=await runFileAnalysisOperator({mode:'local-rehearsal',root:args[1],request,destination:args[3],
   review:async(stage,manifest,command)=>{
    const notice={intake:'Hashing reads source bytes; no plaintext is shown in the initial metadata review.',source:'Authorize the reviewed source snapshots.',execution:'Review exact plaintext task inputs and worker plan.',export:'Full evidence contains plaintext source data. Publish only to the private destination.'}[stage];
    process.stderr.write(notice+'\n'+manifest+'\nType exactly: '+command+'\n');
    return rl.question('Confirmation: ');
   }});
  console.log(terminalJson(result));
  if(result.state!=='completed'||(args.length===4&&!result.export))process.exitCode=1;
 }finally{rl.close();}
}
try{await main();}catch(e){
 const code=typeof e?.message==='string'&&/^[A-Z_]{1,80}$/.test(e.message)?e.message:'OPERATION_REFUSED';
 console.error('File analysis: '+code);process.exitCode=1;
}
