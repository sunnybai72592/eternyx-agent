import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {parseReviewedIntakeRecord,verifyReviewedIntakeRecord} from './reviewed-intake-verifier.mjs';
const MAX=1048576;
export function readBoundedRecord(path){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const st=fstatSync(fd);
  if(!st.isFile()||st.size>MAX)throw Error('INVALID_RECORD_FILE');
  const bytes=Buffer.alloc(MAX+1);
  let n=0;
  while(n<bytes.length){const count=readSync(fd,bytes,n,bytes.length-n,null);if(!count)break;n+=count}
  if(n>MAX)throw Error('INVALID_RECORD_FILE');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n));
 }finally{closeSync(fd)}
}
export function runEvidenceCli(args,{read=readBoundedRecord,write=console.log,error=console.error}={}){
 if(args.length===1&&args[0]==='--help'){write('Usage: node src/reviewed-evidence-cli.mjs <record.json> <review-sha256> <actor> <tenant>');return 0}
 if(args.length!==4||!args.every(x=>typeof x==='string')||!args[0]||!(/^[a-f0-9]{64}$/).test(args[1])||!args.slice(2).every(x=>/^[A-Za-z0-9_-]{1,64}$/.test(x))){error('INVALID_ARGUMENTS');return 2}
 try{
  const [path,anchor,actor,tenant]=args;
  const record=parseReviewedIntakeRecord(read(path));
  const result=verifyReviewedIntakeRecord(record,anchor,{actor,tenant,resource:'local-compute'});
  write(JSON.stringify(result));return 0;
 }catch{error('RECORD_VERIFICATION_FAILED');return 1}
}
