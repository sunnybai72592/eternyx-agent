import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {APPLICATION_PACKAGE_MAX_BYTES,verifyApplicationPackage,replayApplicationPackage} from './persistent-application-acceptance.mjs';
// A trusted operator supplies a local file path. No imported source executes.
function readPackage(path){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const stat=fstatSync(fd);if(!stat.isFile()||stat.size>APPLICATION_PACKAGE_MAX_BYTES)throw Error('APP_PACKAGE_LIMIT');
  const bytes=Buffer.alloc(APPLICATION_PACKAGE_MAX_BYTES+1);let offset=0;
  while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;}
  if(offset>APPLICATION_PACKAGE_MAX_BYTES)throw Error('APP_PACKAGE_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
 }finally{closeSync(fd);}
}
try{
 const [mode,path,confirmation,...extra]=process.argv.slice(2);
 if(!path||extra.length||!['verify','replay'].includes(mode)||(mode==='verify'&&confirmation!==undefined)||(mode==='replay'&&!confirmation))throw Error('USAGE');
 const pkg=readPackage(path);
 const result=mode==='verify'?verifyApplicationPackage(pkg):await replayApplicationPackage(pkg,confirmation);
 console.log(JSON.stringify(result,null,2));
}catch(e){
 console.error(e.message==='USAGE'?'Usage: node src/application-package-cli.mjs verify <file> | replay <file> "REPLAY <packageHash>"':/^APP_PACKAGE_[A-Z_]+$/.test(e.message)?e.message:'APP_PACKAGE_REJECTED');
 process.exitCode=1;
}
