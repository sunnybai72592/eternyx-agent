import {createCollectiveReview} from './collective-review.mjs';
try{
 const [mode,businessId,sellerId,assetId,digest,...extra]=process.argv.slice(2);
 if(extra.length||!businessId||!sellerId||!assetId||!['--review','--analyze'].includes(mode)||(mode==='--review'&&digest!==undefined)||(mode==='--analyze'&&!/^[a-f0-9]{64}$/.test(digest??'')))throw Error('INVALID_ARGUMENTS');
 const chunks=[];let bytes=0;
 for await(const chunk of process.stdin){bytes+=chunk.length;if(bytes>262144)throw Error('INPUT_TOO_LARGE');chunks.push(chunk);}
 const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
 const r=createCollectiveReview({mode:'offline-review',scope:{businessId,sellerId,assetId},input});
 console.log(JSON.stringify(mode==='--review'?r.review():r.analyze('APPROVE '+digest),null,2));
}catch{console.error(JSON.stringify({state:'failed',error:'COLLECTIVE_REVIEW_FAILED'}));process.exitCode=1;}
