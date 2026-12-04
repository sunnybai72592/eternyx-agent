import {open} from 'node:fs/promises';
import {createCommerceReview} from './commerce-review.mjs';
try{
 const [mode,sellerId,path,digest,...extra]=process.argv.slice(2);
 if(!sellerId||!path||extra.length||!['--review','--reconcile'].includes(mode)||(mode==='--review'&&digest!==undefined)||(mode==='--reconcile'&&!/^[a-f0-9]{64}$/.test(digest??'')))throw Error('Usage: --review <sellerId> <snapshot.json> OR --reconcile <sellerId> <snapshot.json> <reviewHash>');
 const file=await open(path,'r');let snapshot;
 try{
  if(!(await file.stat()).isFile())throw Error('REGULAR_FILE_REQUIRED');
  const buffer=Buffer.alloc(262145);let n=0;
  while(n<buffer.length){const {bytesRead}=await file.read(buffer,n,buffer.length-n,null);if(!bytesRead)break;n+=bytesRead;}
  if(n>262144)throw Error('SNAPSHOT_TOO_LARGE');
  snapshot=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,n)));
 }finally{await file.close();}
 const session=createCommerceReview({mode:'offline-review',sellerId,snapshot});
 console.log(JSON.stringify(mode==='--review'?session.review():session.reconcile('APPROVE '+digest),null,2));
}catch(e){console.error(JSON.stringify({state:'failed',error:e instanceof Error?e.message:'UNKNOWN_ERROR'}));process.exitCode=1;}
