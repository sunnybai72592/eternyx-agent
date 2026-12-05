import http from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {analyzeMedia} from './media-analysis.mjs';

const fail=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const modelOK=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(v)&&!/cloud|remote/i.test(v);
const languageOK=v=>v===null||(typeof v==='string'&&/^[a-z]{2}$/.test(v));
const configOK=v=>exact(v,['model','port','timeoutMs'])&&modelOK(v.model)&&Number.isInteger(v.port)&&v.port>=1&&v.port<=65535&&Number.isInteger(v.timeoutMs)&&v.timeoutMs>=1&&v.timeoutMs<=120000;
const TTL=300000,MAX_RESPONSE=65536;
const transcriptOK=v=>typeof v==='string'&&v.isWellFormed()&&Buffer.byteLength(v)<=16384&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(v);

function prepareAudio(input){
 if(input?.format!=='wav16')fail('SPEECH_AUDIO_REQUIRED');
 const measured=analyzeMedia(input),bytes=Buffer.from(input.base64,'base64');
 const {channels,sampleRate,frames,durationMs}=measured.inspection.metrics;
 return {measured,bytes,source:{format:'wav16',contentHash:measured.inspection.contentHash,byteLength:bytes.length,channels,sampleRate,frames,durationMs}};
}
function statistics(text){
 return {characters:Array.from(text).length,words:(text.match(/\S+/gu)??[]).length,lines:text?1+(text.match(/\r\n|\r|\n/gu)??[]).length:0};
}
function requestSpeech(config,language,bytes,timeoutMs){
 // Random MIME boundary, checked against the actual uploaded audio bytes.
 // Only fixed protocol fields; no arbitrary prompt, file path or URL.
 let boundary;
 do{boundary='eternyx-'+randomBytes(24).toString('hex');}while(bytes.includes(boundary));
 const part=(name,value)=>Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="'+name+'"\r\n\r\n'+value+'\r\n');
 const body=Buffer.concat([part('model',config.model),part('response_format','json'),...(language===null?[]:[part('language',language)]),
 Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n'),bytes,Buffer.from('\r\n--'+boundary+'--\r\n')]);
 return new Promise((resolve,reject)=>{
  let req,timer,settled=false;
  const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);if(error){req?.destroy();reject(Error(error));}else resolve(value);};
  req=http.request({hostname:'127.0.0.1',port:config.port,path:'/v1/audio/transcriptions',method:'POST',agent:false,
   headers:{'Content-Type':'multipart/form-data; boundary='+boundary,'Content-Length':body.length,'Accept':'application/json'}},res=>{
   if(res.statusCode!==200){finish('SPEECH_HTTP_ERROR');return;}
   if(!/^application\/json(?:\s*;|$)/i.test(res.headers['content-type']??'')){finish('SPEECH_RESPONSE_TYPE');return;}
   let size=0;const chunks=[];
   res.on('data',c=>{size+=c.length;if(size>MAX_RESPONSE){finish('SPEECH_RESPONSE_LIMIT');return;}chunks.push(c);});
   res.on('error',()=>finish('SPEECH_CONNECTION_ERROR'));res.on('aborted',()=>finish('SPEECH_CONNECTION_ERROR'));
   res.on('end',()=>{
    if(settled)return;
    try{
     const raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
     if(!exact(raw,['text'])||!transcriptOK(raw.text))fail('SPEECH_INVALID_RESPONSE');
     finish(null,raw.text);
    }catch{finish('SPEECH_INVALID_RESPONSE');}
   });
  });
  req.on('error',()=>finish('SPEECH_CONNECTION_ERROR'));
  timer=setTimeout(()=>finish('SPEECH_TIMEOUT'),timeoutMs);req.end(body);
 });
}
function resultFor(manifest,measured,text){
 const body={schema:'eternyx-local-speech-result-v1',reviewHash:hash(manifest),measured,
 transcription:{text,statistics:statistics(text),model:manifest.config.model,languageHint:manifest.language,accuracyVerified:false,modelIdentityVerified:false},
 transport:'ipv4-loopback-http',serverEgressVerified:false,externalActionsAuthorized:false};
 return {...body,resultHash:hash(body)};
}
export function verifySpeechRecord({manifest,result,input,scope,expectedReviewHash}={}){
 try{
  if(!exact(manifest,['schema','scope','eventId','source','config','language','protocol','createdAt','expiresAt'])||manifest.schema!=='eternyx-local-speech-review-v1'||
   !scopeOK(scope)||!equal(scope,manifest.scope)||!label(manifest.eventId)||!configOK(manifest.config)||!languageOK(manifest.language)||manifest.protocol!=='multipart-wav-json-text-v1'||
   !Number.isSafeInteger(manifest.createdAt)||manifest.createdAt<0||!Number.isSafeInteger(manifest.expiresAt)||manifest.expiresAt!==manifest.createdAt+TTL||
   !hex(expectedReviewHash)||hash(manifest)!==expectedReviewHash||!transcriptOK(result?.transcription?.text))return false;
  const audio=prepareAudio(input);
  return equal(audio.source,manifest.source)&&equal(result,resultFor(manifest,audio.measured,result.transcription.text));
 }catch{return false;}
}
// Explicitly configured trusted local server, not authenticated hosting.
// A transcript is data, never a command. No retries or automatic actions.
export function createLocalSpeechSession({mode='locked',scope,model,port=8080,timeoutMs=60000,clock=Date.now}={}){
 if(mode!=='local-rehearsal')fail('SPEECH_LOCKED');
 const config={model,port,timeoutMs};
 if(!scopeOK(scope)||!configOK(config)||typeof clock!=='function')fail('SPEECH_CONFIG');
 const owner=structuredClone(scope);let record=null,prepared=null,active=false,closed=false,last=-1;
 function now(){if(closed)fail('SPEECH_CLOSED');const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-TTL)fail('SPEECH_CLOCK');last=t;return t;}
 function check(c){now();if(!equal(c,owner))fail('SPEECH_SCOPE');}
 function expire(){if(record?.state==='awaiting_review'&&now()>=record.manifest.expiresAt){record.state='expired';prepared=null;}}
 function prepare(c,q){
  check(c);if(record)fail('SPEECH_CAPACITY');
  if(!exact(q,['eventId','input','language'])||!label(q.eventId)||!languageOK(q.language))fail('SPEECH_REQUEST');
  const audio=prepareAudio(q.input),createdAt=now(),manifest={schema:'eternyx-local-speech-review-v1',scope:owner,eventId:q.eventId,source:audio.source,config,language:q.language,protocol:'multipart-wav-json-text-v1',createdAt,expiresAt:createdAt+TTL};
  prepared=audio;record={state:'awaiting_review',manifest,reviewHash:hash(manifest),result:null};return structuredClone(record);
 }
 async function execute(c,q){
  check(c);expire();if(record?.state!=='awaiting_review')fail('SPEECH_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='SEND_AUDIO '+record.reviewHash)fail('SPEECH_APPROVAL');
  active=true;record.state='running';
  try{
   const remaining=record.manifest.expiresAt-now();if(remaining<=0)fail('SPEECH_EXPIRED');
   const text=await requestSpeech(config,record.manifest.language,prepared.bytes,Math.min(timeoutMs,remaining));
   if(now()>=record.manifest.expiresAt)fail('SPEECH_EXPIRED');
   record.result=resultFor(record.manifest,prepared.measured,text);record.state='completed';
  }catch(e){record.state='failed';throw e;}
  finally{active=false;prepared=null;}
  return structuredClone(record);
 }
 function cancel(c){check(c);expire();if(record?.state!=='awaiting_review')fail('SPEECH_INACTIVE');record.state='cancelled';prepared=null;return structuredClone(record);}
 function close(){if(active)fail('SPEECH_BUSY');closed=true;record=null;prepared=null;}
 return Object.freeze({prepare,execute,cancel,inspect:c=>{check(c);expire();return structuredClone(record);},close});
}
