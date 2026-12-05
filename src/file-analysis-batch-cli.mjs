import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {reconcileFileAnalysisBatch,validateFileBatchReferences} from './file-analysis-batch.mjs';
const fail=c=>{throw Error(c);};
function readJSON(path,limit){
 if(typeof constants.O_NOFOLLOW!=='number')fail('FILE_BATCH_PLATFORM');
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|(constants.O_NONBLOCK??0));
 try{
  const st=fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||st.size>limit)fail('FILE_BATCH_INPUT_LIMIT');
  const b=Buffer.alloc(limit+1);let n=0;
  while(n<b.length){const k=readSync(fd,b,n,b.length-n,null);if(k===0)break;n+=k;}
  if(n>limit)fail('FILE_BATCH_INPUT_LIMIT');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(0,n));
  return JSON.parse(text);
 }finally{closeSync(fd);}
}
try{
 const args=process.argv.slice(2);
 if(args.length===1&&args[0]==='--help')console.log('Usage: node src/file-analysis-batch-cli.mjs <independent-references.json> [receipt.json ...] (maximum 12 submissions)');
 else{
  if(args.length<1||args.length>13||args.some(x=>x.startsWith('--')))fail('FILE_BATCH_USAGE');
  const refs=validateFileBatchReferences(readJSON(args[0],16384));
  const submissions=args.slice(1).map(path=>{try{return readJSON(path,2*1024*1024);}catch{return null;}});
  const report=reconcileFileAnalysisBatch(refs,submissions);
  console.log(JSON.stringify(report));if(report.state!=='complete')process.exitCode=2;
 }
}catch(e){
 const message=typeof e?.message==='string'&&/^FILE_BATCH_[A-Z_]{1,60}$/.test(e.message)?e.message:'FILE_BATCH_INPUT_DENIED';
 console.error(JSON.stringify({state:'failed',error:message}));process.exitCode=1;
}
