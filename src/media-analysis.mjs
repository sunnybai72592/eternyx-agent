import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {inspectMedia} from './media-inspection.mjs';

const fail=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const luminance=(r,g,b)=>Math.floor((299*r+587*g+114*b)/1000);
const mean=(sum,n)=>n?Math.round(sum/n):null;
const TTL=300000;

function spatial(b,base){
 const {width:w,height:h}=base.metrics,stride=Math.ceil(w*3/4)*4,topDown=b.readInt32LE(22)<0;
 const pixels=new Uint8Array(w*h),histogram=Array(16).fill(0);
 const colorHistogram={red:Array(8).fill(0),green:Array(8).fill(0),blue:Array(8).fill(0)};
 const quadrants=Array.from({length:4},(_,i)=>({region:['top-left','top-right','bottom-left','bottom-right'][i],pixels:0,sum:0}));
 let min=255,max=0,total=0,squared=0,grayscale=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const p=54+(topDown?y:h-1-y)*stride+x*3;
  const r=b[p+2],g=b[p+1],bl=b[p],l=luminance(r,g,bl);
  pixels[y*w+x]=l;histogram[l>>4]++;colorHistogram.red[r>>5]++;colorHistogram.green[g>>5]++;colorHistogram.blue[bl>>5]++;
  const q=quadrants[(y<Math.ceil(h/2)?0:2)+(x<Math.ceil(w/2)?0:1)];q.pixels++;q.sum+=l;
  min=Math.min(min,l);max=Math.max(max,l);total+=l;squared+=l*l;if(r===g&&g===bl)grayscale++;
 }
 let horizontalPairs=0,verticalPairs=0,horizontalStrong=0,verticalStrong=0,gradientSum=0;
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const i=y*w+x;
  if(x+1<w){const d=Math.abs(pixels[i]-pixels[i+1]);horizontalPairs++;gradientSum+=d;if(d>=32)horizontalStrong++;}
  if(y+1<h){const d=Math.abs(pixels[i]-pixels[i+w]);verticalPairs++;gradientSum+=d;if(d>=32)verticalStrong++;}
 }
 const n=w*h;
 return {luminanceHistogram:histogram,colorHistogram,regions:quadrants.map(({sum,...q})=>({...q,meanLuminance:mean(sum,q.pixels)})),
  contrast:{minimum:min,maximum:max,range:max-min,mean:mean(total,n),stdDev:Math.round(Math.sqrt(Math.max(0,squared/n-(total/n)**2)))},
  edges:{threshold:32,horizontalPairs,verticalPairs,horizontalStrong,verticalStrong,meanAdjacentDifference:mean(gradientSum,horizontalPairs+verticalPairs)},
  grayscalePixels:grayscale,semanticUnderstanding:false};
}

function signal(b,base){
 const {channels,sampleRate,frames}=base.metrics;
 const size=Math.max(1,Math.ceil(frames/16));
 const channelData=Array.from({length:channels},()=>({sum:0,positive:0,negative:0,zeroCrossings:0,previousSign:0,nearSilent:0}));
 const windows=[];
 let difference=0;
 for(let f=0;f<frames;f++){
  if(f%size===0)windows.push({startFrame:f,frames:0,channels:Array.from({length:channels},()=>({peak:0,squares:0,nearSilent:0}))});
  const window=windows.at(-1);window.frames++;
  for(let ch=0;ch<channels;ch++){
   const v=b.readInt16LE(44+(f*channels+ch)*2),s=channelData[ch],w=window.channels[ch],sign=Math.sign(v);
   s.sum+=v;if(v>0)s.positive++;if(v<0)s.negative++;
   // Zero samples do not create spurious sign changes.
   if(sign){if(s.previousSign&&sign!==s.previousSign)s.zeroCrossings++;s.previousSign=sign;}
   if(Math.abs(v)<=32){s.nearSilent++;w.nearSilent++;}
   w.peak=Math.max(w.peak,Math.abs(v));w.squares+=v*v;
  }
  if(channels===2)difference+=Math.abs(b.readInt16LE(44+f*4)-b.readInt16LE(46+f*4));
 }
 return {silenceThreshold:32,channels:channelData.map(({sum,previousSign,...s})=>({...s,dcOffset:mean(sum,frames)})),
  windows:windows.map(w=>({startFrame:w.startFrame,frames:w.frames,startMs:Math.round(w.startFrame*1000/sampleRate),
   channels:w.channels.map(({squares,...s})=>({...s,rms:Math.round(Math.sqrt(squares/w.frames))}))})),
  stereoMeanAbsoluteDifference:channels===2?mean(difference,frames):null,speechRecognized:false};
}

// Reuse the existing strict format, size, dimension and duration validator.
export function analyzeMedia(input){
 const base=inspectMedia(input),b=Buffer.from(input.base64,'base64');
 return {schema:'eternyx-media-analysis-v1',inspection:base,analysis:input.format==='bmp24'?spatial(b,base):signal(b,base)};
}

function compute(manifest,inputs){
 if(!exact(manifest,['schema','scope','eventId','sources','createdAt','expiresAt'])||manifest.schema!=='eternyx-media-analysis-review-v1'||!scopeOK(manifest.scope)||!label(manifest.eventId)||
 !Number.isSafeInteger(manifest.createdAt)||manifest.createdAt<0||!Number.isSafeInteger(manifest.expiresAt)||manifest.expiresAt!==manifest.createdAt+TTL||
 !Array.isArray(inputs)||inputs.length<1||inputs.length>3||!Array.isArray(manifest.sources)||manifest.sources.length!==inputs.length)fail('MEDIA_ANALYSIS_MANIFEST');
 const analyses=inputs.map((input,i)=>{
  const data=analyzeMedia(input),b=data.inspection,s=manifest.sources[i];
  if(!equal(s,{id:'media-'+(i+1),format:b.format,byteLength:b.byteLength,contentHash:b.contentHash}))fail('MEDIA_ANALYSIS_SOURCE_MISMATCH');
  return {id:s.id,...data};
 });
 const body={schema:'eternyx-media-analysis-result-v1',reviewHash:hash(manifest),analyses,networkUsed:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}

// Verification requires original media bytes and an independently retained
// review hash; a hash alone is not identity or proof of execution.
export function verifyMediaAnalysis({manifest,result,inputs,scope,expectedReviewHash}={}){
 try{return scopeOK(scope)&&equal(scope,manifest.scope)&&hex(expectedReviewHash)&&hash(manifest)===expectedReviewHash&&equal(compute(manifest,inputs),result);}
 catch{return false;}
}

// One bounded local session; the operator supplies already selected bytes.
export function createMediaAnalysisSession({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='local-rehearsal')fail('MEDIA_ANALYSIS_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function')fail('MEDIA_ANALYSIS_CONFIG');
 const owner=structuredClone(scope);let record=null,inputs=null,closed=false,last=-1;
 function now(){if(closed)fail('MEDIA_ANALYSIS_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)fail('MEDIA_ANALYSIS_CLOCK');last=t;return t;}
 function check(c){now();if(!equal(c,owner))fail('MEDIA_ANALYSIS_SCOPE');}
 function expire(){if(record?.state==='awaiting_review'&&now()>=record.manifest.expiresAt){record.state='expired';inputs=null;}}
 function prepare(c,q){
  check(c);if(record)fail('MEDIA_ANALYSIS_CAPACITY');
  if(!exact(q,['eventId','inputs'])||!label(q.eventId)||!Array.isArray(q.inputs)||q.inputs.length<1||q.inputs.length>3)fail('MEDIA_ANALYSIS_REQUEST');
  const candidate=structuredClone(q.inputs);
  const sources=Array.from(candidate,(input,i)=>{
   const base=inspectMedia(input);
   return {id:'media-'+(i+1),format:base.format,byteLength:base.byteLength,contentHash:base.contentHash};
  });
  const createdAt=now(),manifest={schema:'eternyx-media-analysis-review-v1',scope:owner,eventId:q.eventId,sources,createdAt,expiresAt:createdAt+TTL};
  inputs=candidate;record={state:'awaiting_review',manifest,reviewHash:hash(manifest),result:null};return structuredClone(record);
 }
 function execute(c,q){
  check(c);expire();if(record?.state!=='awaiting_review')fail('MEDIA_ANALYSIS_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='APPROVE '+record.reviewHash)fail('MEDIA_ANALYSIS_APPROVAL');
  record.state='failed';
  try{
   const result=compute(record.manifest,inputs);
   if(now()>=record.manifest.expiresAt)fail('MEDIA_ANALYSIS_EXPIRED');
   record.result=result;record.state='completed';
  }finally{inputs=null;}
  return structuredClone(record);
 }
 function cancel(c){check(c);expire();if(record?.state!=='awaiting_review')fail('MEDIA_ANALYSIS_INACTIVE');record.state='cancelled';inputs=null;return structuredClone(record);}
 function close(){closed=true;record=null;inputs=null;}
 return Object.freeze({prepare,execute,cancel,inspect:c=>{check(c);expire();return structuredClone(record);},close});
}
