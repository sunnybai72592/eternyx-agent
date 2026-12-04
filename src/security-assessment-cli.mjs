import {open} from 'node:fs/promises';
import {createSecurityAssessment} from './security-assessment.mjs';
try{
 const [mode,path,hash,...extra]=process.argv.slice(2);
 if(!path||extra.length||!['--review','--assess'].includes(mode)||(mode==='--review'&&hash!==undefined)||(mode==='--assess'&&!/^[a-f0-9]{64}$/.test(hash??'')))throw Error('Usage: security-assessment-cli.mjs --review <snapshot.json> OR --assess <snapshot.json> <reviewHash>');
 const file=await open(path,'r');let snapshot;
 try{
  if(!(await file.stat()).isFile())throw Error('REGULAR_FILE_REQUIRED');
  const buf=Buffer.alloc(16385);let n=0;
  while(n<buf.length){const {bytesRead}=await file.read(buf,n,buf.length-n,null);if(!bytesRead)break;n+=bytesRead;}
  if(n>16384)throw Error('SNAPSHOT_TOO_LARGE');
  snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n)));
 }finally{await file.close();}
 const session=createSecurityAssessment({mode:'offline-review',snapshot});
 console.log(JSON.stringify(mode==='--review'?session.review():session.assess('APPROVE '+hash),null,2));
}catch(e){console.error(JSON.stringify({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));process.exitCode=1;}
