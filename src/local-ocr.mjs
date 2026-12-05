import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {analyzeMedia} from './media-analysis.mjs';

const BIN='/usr/bin/tesseract',TTL=300000,MAX_OUTPUT=131072;
const HEADER='level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
const fail=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const wordOK=v=>typeof v==='string'&&v.trim().length>0&&v.isWellFormed()&&Buffer.byteLength(v)<=512&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(v);
const languageOK=v=>typeof v==='string'&&/^[a-z]{3}(?:\+[a-z]{3})?$/.test(v);
const configOK=v=>exact(v,['engine','language','layout','timeoutMs'])&&v.engine==='tesseract-fixed-posix-v1'&&languageOK(v.language)&&['block','sparse'].includes(v.layout)&&int(v.timeoutMs,1,30000);
function prepareImage(input){
 if(input?.format!=='bmp24')fail('OCR_IMAGE_REQUIRED');
 const measured=analyzeMedia(input),b=Buffer.from(input.base64,'base64'),{width,height}=measured.inspection.metrics;
 const stride=Math.ceil(width*3/4)*4,top=b.readInt32LE(22)<0,raw=Buffer.alloc(width*height*3);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const src=54+(top?y:height-1-y)*stride+x*3,dst=(y*width+x)*3;
  raw[dst]=b[src+2];raw[dst+1]=b[src+1];raw[dst+2]=b[src];
 }
 const ppm=Buffer.concat([Buffer.from('P6\n'+width+' '+height+'\n255\n'),raw]);
 return {measured,ppm,source:{format:'bmp24',contentHash:measured.inspection.contentHash,byteLength:b.length,width,height,transportFormat:'ppm-rgb8',transportHash:sha(ppm)}};
}
function validateWords(words,w,h){
 if(!Array.isArray(words)||words.length>256)fail('OCR_WORD_LIMIT');
 const seen=new Set();
 for(const v of words){
  if(!exact(v,['block','paragraph','line','word','left','top','width','height','confidenceBasisPoints','text'])||
   !['block','paragraph','line','word'].every(k=>int(v[k],1,10000))||!int(v.left,0,w-1)||!int(v.top,0,h-1)||
   !int(v.width,1,w-v.left)||!int(v.height,1,h-v.top)||!int(v.confidenceBasisPoints,0,10000)||!wordOK(v.text))fail('OCR_INVALID_WORD');
  const key=[v.block,v.paragraph,v.line,v.word].join(':');if(seen.has(key))fail('OCR_DUPLICATE_WORD');seen.add(key);
 }
}
export function parseOcrTsv(tsv,width,height){
 if(typeof tsv!=='string'||!tsv.isWellFormed()||Buffer.byteLength(tsv)>MAX_OUTPUT||!int(width,1,512)||!int(height,1,512))fail('OCR_INVALID_TSV');
 const rows=tsv.replace(/\r\n/g,'\n').split('\n');
 if(rows.pop()!==''||rows.shift()!==HEADER||rows.length<1||rows.length>1024)fail('OCR_INVALID_TSV');
 const words=[];let pages=0;
 for(const row of rows){
  const cols=row.split('\t');
  if(cols.length!==12||!cols.slice(0,10).every(s=>/^(?:0|[1-9][0-9]{0,5})$/.test(s)))fail('OCR_INVALID_TSV');
  const [level,page,block,paragraph,line,word,left,top,w,h]=cols.slice(0,10).map(Number),conf=cols[10],text=cols[11];
  if(page!==1||!int(level,1,5)||left+w>width||top+h>height)fail('OCR_INVALID_TSV');
  if(level===1){pages++;if(pages!==1||left!==0||top!==0||w!==width||h!==height)fail('OCR_INVALID_TSV');}
  if(level!==5){if(conf!=='-1'||text!=='')fail('OCR_INVALID_TSV');continue;}
  if(pages!==1||!/^(?:[0-9]{1,2}(?:\.[0-9]{1,8})?|100(?:\.0{1,8})?)$/.test(conf))fail('OCR_INVALID_TSV');
  words.push({block,paragraph,line,word,left,top,width:w,height:h,confidenceBasisPoints:Math.round(Number(conf)*100),text});
 }
 if(pages!==1)fail('OCR_INVALID_TSV');
 validateWords(words,width,height);return words;
}
function layout(words,w,h){
 validateWords(words,w,h);
 const groups=new Map();
 for(const v of words){
  const key=[v.block,v.paragraph,v.line].join(':');
  if(!groups.has(key))groups.set(key,{block:v.block,paragraph:v.paragraph,line:v.line,words:[]});
  groups.get(key).words.push(v);
 }
 const lines=Array.from(groups.values()).map(g=>{
  const sorted=g.words.slice().sort((a,b)=>a.word-b.word),left=Math.min(...sorted.map(v=>v.left)),top=Math.min(...sorted.map(v=>v.top));
  return {block:g.block,paragraph:g.paragraph,line:g.line,text:sorted.map(v=>v.text).join(' '),left,top,
   width:Math.max(...sorted.map(v=>v.left+v.width))-left,height:Math.max(...sorted.map(v=>v.top+v.height))-top};
 });
 const text=lines.map(v=>v.text).join('\n');
 return {words,lines,text,statistics:{recognizedWords:words.length,lines:lines.length,characters:Array.from(text).length,
  meanConfidenceBasisPoints:words.length?Math.round(words.reduce((s,v)=>s+v.confidenceBasisPoints,0)/words.length):null},accuracyVerified:false};
}
function runOcr(config,ppm,timeoutMs){
 return new Promise((resolve,reject)=>{
  let dir,child,timer,reason=null,settled=false,size=0,errSize=0;const chunks=[];
  function finish(error,value){
   if(settled)return;settled=true;clearTimeout(timer);
   try{if(dir)rmSync(dir,{recursive:true,force:true});}catch{error='OCR_CLEANUP_FAILED';}
   if(error)reject(Error(error));else resolve(value);
  }
  function stop(code){reason??=code;if(child?.pid&&!settled)child.kill('SIGKILL');}
  try{
   dir=mkdtempSync(join(tmpdir(),'eternyx-ocr-'));
   child=spawn(BIN,['stdin','stdout','-l',config.language,'--psm',config.layout==='block'?'6':'11','tsv'],{
    cwd:dir,env:{LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1'},shell:false,stdio:['pipe','pipe','pipe']});
   child.stdout.on('data',c=>{size+=c.length;if(size>MAX_OUTPUT)stop('OCR_OUTPUT_LIMIT');else if(!reason)chunks.push(c);});
   child.stderr.on('data',c=>{errSize+=c.length;if(errSize>16384)stop('OCR_OUTPUT_LIMIT');});
   child.stdin.on('error',()=>stop('OCR_INPUT_FAILED'));
   child.once('error',()=>{reason??='OCR_START_FAILED';});
   child.once('close',(code,signal)=>{
    if(reason||code!==0||signal){finish(reason??'OCR_ENGINE_FAILED');return;}
    try{finish(null,new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{finish('OCR_INVALID_UTF8');}
   });
   timer=setTimeout(()=>stop('OCR_TIMEOUT'),timeoutMs);child.stdin.end(ppm);
  }catch{if(child)stop('OCR_START_FAILED');else finish('OCR_START_FAILED');}
 });
}
function resultFor(manifest,measured,words){
 const body={schema:'eternyx-local-ocr-result-v1',reviewHash:hash(manifest),measured,recognition:layout(words,manifest.source.width,manifest.source.height),
 engineIdentityVerified:false,externalActionsAuthorized:false};
 return {...body,resultHash:hash(body)};
}
// Original image and independent review anchor are required. This verifies
// deterministic measurements and recognized layout consistency, not OCR truth.
export function verifyOcrRecord({manifest,result,input,scope,expectedReviewHash}={}){
 try{
  if(!exact(manifest,['schema','scope','eventId','source','config','createdAt','expiresAt'])||manifest.schema!=='eternyx-local-ocr-review-v1'||
   !scopeOK(scope)||!equal(scope,manifest.scope)||!label(manifest.eventId)||!configOK(manifest.config)||!int(manifest.createdAt,0,Number.MAX_SAFE_INTEGER-TTL)||
   manifest.expiresAt!==manifest.createdAt+TTL||!hex(expectedReviewHash)||hash(manifest)!==expectedReviewHash)return false;
  const image=prepareImage(input);
  return equal(image.source,manifest.source)&&equal(result,resultFor(manifest,image.measured,result.recognition.words));
 }catch{return false;}
}
export function createLocalOcrSession({mode='locked',scope,language='eng',layout='block',timeoutMs=10000,clock=Date.now}={}){
 if(mode!=='local-rehearsal')fail('OCR_LOCKED');
 const config={engine:'tesseract-fixed-posix-v1',language,layout,timeoutMs};
 if(process.platform==='win32'||!scopeOK(scope)||!configOK(config)||typeof clock!=='function')fail('OCR_CONFIG');
 const owner=structuredClone(scope);let record=null,prepared=null,active=false,closed=false,last=-1;
 function now(){if(closed)fail('OCR_CLOSED');const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)fail('OCR_CLOCK');last=t;return t;}
 function check(c){now();if(!equal(c,owner))fail('OCR_SCOPE');}
 function expire(){if(record?.state==='awaiting_review'&&now()>=record.manifest.expiresAt){record.state='expired';prepared=null;}}
 function prepare(c,q){
  check(c);if(record)fail('OCR_CAPACITY');
  if(!exact(q,['eventId','input'])||!label(q.eventId))fail('OCR_REQUEST');
  const image=prepareImage(q.input),createdAt=now(),manifest={schema:'eternyx-local-ocr-review-v1',scope:owner,eventId:q.eventId,source:image.source,config,createdAt,expiresAt:createdAt+TTL};
  prepared=image;record={state:'awaiting_review',manifest,reviewHash:hash(manifest),result:null};return structuredClone(record);
 }
 async function execute(c,q){
  check(c);expire();if(record?.state!=='awaiting_review')fail('OCR_INACTIVE');
  if(!exact(q,['reviewHash','confirmation'])||q.reviewHash!==record.reviewHash||q.confirmation!=='EXTRACT_TEXT '+record.reviewHash)fail('OCR_APPROVAL');
  active=true;record.state='running';
  try{
   const remaining=record.manifest.expiresAt-now();if(remaining<=0)fail('OCR_EXPIRED');
   const tsv=await runOcr(config,prepared.ppm,Math.min(timeoutMs,remaining));
   if(now()>=record.manifest.expiresAt)fail('OCR_EXPIRED');
   const words=parseOcrTsv(tsv,prepared.source.width,prepared.source.height);
   record.result=resultFor(record.manifest,prepared.measured,words);record.state='completed';
  }catch(e){record.state='failed';throw e;}
  finally{active=false;prepared=null;}
  return structuredClone(record);
 }
 function cancel(c){check(c);expire();if(record?.state!=='awaiting_review')fail('OCR_INACTIVE');record.state='cancelled';prepared=null;return structuredClone(record);}
 function close(){if(active)fail('OCR_BUSY');closed=true;record=null;prepared=null;}
 return Object.freeze({prepare,execute,cancel,inspect:c=>{check(c);expire();return structuredClone(record);},close});
}
