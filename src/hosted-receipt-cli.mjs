import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {verifyHostedReceipt} from './hosted-receipt-verifier.mjs';

const MAX_BYTES=64*1024;
let fd;
try{
 if(process.argv.length!==3)throw new Error('USAGE');
 fd=openSync(process.argv[2],constants.O_RDONLY|(constants.O_NONBLOCK??0));
 if(!fstatSync(fd).isFile())throw new Error('INVALID_FILE');
 const buf=Buffer.alloc(MAX_BYTES+1);
 let offset=0;
 while(offset<buf.length){
  const n=readSync(fd,buf,offset,buf.length-offset,null);
  if(!n)break;
  offset+=n;
 }
 if(offset>MAX_BYTES)throw new Error('FILE_TOO_LARGE');
 const job=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,offset)));
 console.log(JSON.stringify(verifyHostedReceipt(job),null,2));
}catch{
 console.error('Receipt rejected. Supply one completed Eternyx staging receipt JSON file (up to 64 KiB).');
 process.exitCode=1;
}finally{if(fd!==undefined)closeSync(fd);}
