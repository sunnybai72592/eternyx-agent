import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {verifyApplicationPackage,replayApplicationPackage} from './persistent-application-acceptance.mjs';
import {RELATIONAL_PACKAGE_MAX_BYTES,verifyRelationalApplicationPackage,replayRelationalApplicationPackage} from './relational-application-runtime.mjs';
import {verifyApplicationUpgradePackage,replayApplicationUpgradePackage} from './schema-migration-engine.mjs';
import {verifyProjectReleasePackage,replayProjectReleasePackage} from './project-release-engine.mjs';
// A trusted operator supplies a local file path. No imported source executes.
function readPackage(path){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const stat=fstatSync(fd);if(!stat.isFile()||stat.size>RELATIONAL_PACKAGE_MAX_BYTES)throw Error('APP_PACKAGE_LIMIT');
  const bytes=Buffer.alloc(RELATIONAL_PACKAGE_MAX_BYTES+1);let offset=0;
  while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n;}
  if(offset>RELATIONAL_PACKAGE_MAX_BYTES)throw Error('APP_PACKAGE_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
 }finally{closeSync(fd);}
}
try{
 const [mode,path,confirmation,...extra]=process.argv.slice(2);
 if(!path||extra.length||!['verify','replay'].includes(mode)||(mode==='verify'&&confirmation!==undefined)||(mode==='replay'&&!confirmation))throw Error('USAGE');
 const pkg=readPackage(path);
 const relational=pkg?.schema==='eternyx-relational-application-package-v1';
 const upgrade=pkg?.schema==='eternyx-application-upgrade-package-v1';
 const project=pkg?.schema==='eternyx-project-release-package-v1';
 const result=mode==='verify'?(project?verifyProjectReleasePackage:upgrade?verifyApplicationUpgradePackage:relational?verifyRelationalApplicationPackage:verifyApplicationPackage)(pkg):await (project?replayProjectReleasePackage:upgrade?replayApplicationUpgradePackage:relational?replayRelationalApplicationPackage:replayApplicationPackage)(pkg,confirmation);
 console.log(JSON.stringify(result,null,2));
}catch(e){
 console.error(e.message==='USAGE'?'Usage: node src/application-package-cli.mjs verify <file> | replay <file> "REPLAY <packageHash>"':/^(?:APP_PACKAGE|PROJECT)_[A-Z_]+$/.test(e.message)?e.message:'APP_PACKAGE_REJECTED');
 process.exitCode=1;
}
