import {constants,openSync,closeSync,readSync,fstatSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {runMediaFileInspection,verifyMediaFileRecord} from './media-file-inspection.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';
function readJSON(path,max){
 if(typeof constants.O_NOFOLLOW!=='number')throw Error('MEDIA_FILES_PLATFORM');
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const s=fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.size>max)throw Error('MEDIA_FILES_INPUT');
  const bytes=Buffer.alloc(max+1);let n=0;
  while(n<bytes.length){const k=readSync(fd,bytes,n,bytes.length-n,null);if(!k)break;n+=k;}
  if(n>max)throw Error('MEDIA_FILES_INPUT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n)));
 }finally{closeSync(fd);}
}
try{
 const args=process.argv.slice(2);
 if(args.length===5&&args[0]==='verify'){
  const [,root,file,eventId,reviewHash]=args;
  console.log(terminalJson(verifyMediaFileRecord(readJSON(file,65536),root,eventId,reviewHash)));
 }else{
  if(![3,5].includes(args.length)||args[0]!=='run')throw Error('MEDIA_FILES_USAGE');
  if(!process.stdin.isTTY||!process.stderr.isTTY)throw Error('MEDIA_FILES_INTERACTIVE_REQUIRED');
  const [,root,file,out,filename]=args,request=readJSON(file,16384);
  const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true});
  try{
   const result=await runMediaFileInspection({mode:'local-rehearsal',root,request,...(out?{destination:{root:out,file:filename}}:{}),review:async(stage,manifest,command)=>{
    process.stderr.write(stage+' review:\n'+manifest+'\nType exactly: '+command+'\n');
    return rl.question('Confirmation: ');
   }});
   console.log(terminalJson(result));if(result.state!=='completed'||out&&result.publication?.state!=='completed')process.exitCode=2;
  }finally{rl.close();}
 }
}catch(e){console.error(JSON.stringify({state:'failed',error:/^MEDIA_FILES_[A-Z_]{1,64}$/.test(e.message??'')?e.message:'MEDIA_FILES_REFUSED'}));process.exitCode=1;}
