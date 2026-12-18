import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,realpathSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {resolveBrowserBinary} from './browser-binary.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const text=(v,max)=>typeof v==='string'&&v.length<=max&&v.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(v)&&Buffer.byteLength(v)<=max;
const esc=v=>v.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const script="(()=>{const p=document.querySelector('#document');const v={title:document.querySelector('h1').textContent,paragraphs:Array.from(p.querySelectorAll('p'),x=>x.textContent),viewportWidth:innerWidth,layoutWidth:p.clientWidth,documentWidth:p.scrollWidth,height:Math.ceil(p.getBoundingClientRect().height)};const bytes=new TextEncoder().encode(JSON.stringify(v));document.querySelector('#evidence').setAttribute('data-result',btoa(String.fromCharCode(...bytes)));})();";
const style="html,body{margin:0;padding:0;font:16px sans-serif}main{box-sizing:border-box;padding:16px;overflow-wrap:anywhere}main.narrow{width:390px}main.wide{width:1280px}h1{font-size:24px}p{white-space:pre-wrap}";
function normalize(v){
 if(!exact(v,['title','paragraphs','width'])||!text(v.title,128)||!v.title.trim()||!Array.isArray(v.paragraphs)||v.paragraphs.length<1||v.paragraphs.length>8||!v.paragraphs.every(p=>text(p,512))||![390,1280].includes(v.width))deny('BROWSER_INVALID_DOCUMENT');
 return {title:v.title,paragraphs:[...v.paragraphs],width:v.width};
}
function html(doc){
 const csp="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-"+createHash('sha256').update(script).digest('base64')+"'; style-src 'sha256-"+createHash('sha256').update(style).digest('base64')+"'";
 return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+csp+'"><style>'+style+'</style></head><body><main id="document" class="'+(doc.width===390?'narrow':'wide')+'"><h1>'+esc(doc.title)+'</h1>'+doc.paragraphs.map(p=>'<p>'+esc(p)+'</p>').join('')+'</main><meta id="evidence"><script>'+script+'</script></body></html>';
}
function validEvidence(doc,v){
 return exact(v,['title','paragraphs','viewportWidth','layoutWidth','documentWidth','height'])&&v.title===doc.title&&isDeepStrictEqual(v.paragraphs,doc.paragraphs)&&int(v.viewportWidth,1280,2000)&&v.layoutWidth===doc.width&&v.documentWidth===doc.width&&int(v.height,1,10000);
}
function parse(doc,output){
 const matches=[...output.matchAll(/<meta id="evidence" data-result="([A-Za-z0-9+/=]+)">/g)];
 if(matches.length!==1||matches[0][1].length>32768)deny('BROWSER_EVIDENCE_MISSING');
 const bytes=Buffer.from(matches[0][1],'base64');
 if(bytes.toString('base64')!==matches[0][1])deny('BROWSER_EVIDENCE_DENIED');
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!validEvidence(doc,v))deny('BROWSER_LAYOUT_MISMATCH');
 return v;
}
// Trusted installed Chrome, fixed generated markup, isolated temporary profile.
// No caller URL, script, browser flags, extensions, or credential inputs.
function render(binary,doc,timeout,signal){
 return new Promise(resolve=>{
  let dir,child,timer,grace,reason=null,settled=false,closed=false,out=[],size=0,errSize=0;
  function kill(){if(child?.pid){try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')reason='BROWSER_CLEANUP_UNCERTAIN';}}}
  function finish(value,clean){
   if(settled)return;settled=true;clearTimeout(timer);clearTimeout(grace);signal.removeEventListener('abort',abort);
   if(clean){try{if(dir)rmSync(dir,{recursive:true,force:true});}catch{clean=false;}}
   if(!clean){child?.stdout?.destroy();child?.stderr?.destroy();child?.unref();}
   resolve(clean?value:{error:'BROWSER_CLEANUP_UNCERTAIN',uncertain:true});
  }
  function stop(code){if(settled)return;reason??=code;kill();if(!grace)grace=setTimeout(()=>finish({error:reason},false),2500);}
  const abort=()=>stop('BROWSER_CANCELLED');
  if(signal.aborted){finish({error:'BROWSER_CANCELLED'},true);return;}
  try{
   dir=mkdtempSync(join(tmpdir(),'eternyx-render-'));
   const url='data:text/html;base64,'+Buffer.from(html(doc)).toString('base64');
   child=spawn(binary,['--headless=new','--disable-dev-shm-usage','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check','--no-proxy-server','--user-data-dir='+join(dir,'profile'),'--window-size=1280,900','--force-device-scale-factor=1','--dump-dom',url],{cwd:dir,env:{HOME:dir,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},shell:false,detached:true,stdio:['ignore','pipe','pipe']});
   child.stdout.on('data',b=>{size+=b.length;if(size>131072)stop('BROWSER_OUTPUT_LIMIT');else if(!reason)out.push(b);});
   child.stderr.on('data',b=>{errSize+=b.length;if(errSize>65536)stop('BROWSER_OUTPUT_LIMIT');});
   child.once('error',()=>{reason??='BROWSER_START_FAILED';});
   child.once('close',(code,term)=>{
    closed=true;kill();
    if(reason||code!==0||term){finish({error:reason??'BROWSER_FAILED'},reason!=='BROWSER_CLEANUP_UNCERTAIN');return;}
    try{finish({evidence:parse(doc,new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(out)))},true);}
    catch(e){finish({error:['BROWSER_EVIDENCE_MISSING','BROWSER_LAYOUT_MISMATCH'].includes(e.message)?e.message:'BROWSER_EVIDENCE_DENIED'},true);}
   });
   timer=setTimeout(()=>stop('BROWSER_TIMEOUT'),timeout);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  }catch{if(child&&!closed)stop('BROWSER_START_FAILED');else finish({error:'BROWSER_START_FAILED'},true);}
 });
}
export function createBrowserRenderRuntime({mode='locked',scope,browserBinary=null,clock=Date.now,timeoutMs=25000,maxRuns=16}={}){
 if(mode!=='local-rehearsal')deny('BROWSER_LOCKED');
 if(process.platform!=='linux')deny('BROWSER_PLATFORM_UNSUPPORTED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||typeof clock!=='function'||!int(timeoutMs,1,30000)||!int(maxRuns,1,32)||(browserBinary!==null&&(typeof browserBinary!=='string'||!isAbsolute(browserBinary))))deny('BROWSER_INVALID_CONFIG');
 const requested=resolveBrowserBinary(browserBinary);
 let binary;try{binary=realpathSync(requested);if(!statSync(binary).isFile())throw Error();}catch{deny('BROWSER_BINARY_DENIED');}
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let active=false,quarantined=false,last=-1;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;};
 const check=c=>{if(!exact(c,['actor','tenant'])||c.actor!==owner.actor||c.tenant!==owner.tenant)deny('BROWSER_SCOPE_DENIED');};
 const view=r=>structuredClone(r.record);
 function get(c,id){check(c);const r=runs.get(id);if(!r)deny('BROWSER_RUN_DENIED');if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt)r.record.state='expired';return r;}
 function prepare(c,req){
  check(c);if(quarantined)deny('BROWSER_QUARANTINED');if(!exact(req,['eventId','document'])||!label(req.eventId))deny('BROWSER_INVALID_REQUEST');
  const document=normalize(req.document),manifest={schema:'eternyx-browser-review-v1',scope:owner,eventId:req.eventId,document,htmlHash:sha(html(document)),timeoutMs};
  const reviewHash=hash(manifest);
  if(events.has(req.eventId)){const r=get(c,events.get(req.eventId));if(r.record.reviewHash!==reviewHash)deny('BROWSER_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('BROWSER_CAPACITY');const t=now(),record={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null,error:null};
  runs.set(record.id,{record,controller:null});events.set(req.eventId,record.id);return structuredClone(record);
 }
 async function execute(c,req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('BROWSER_INVALID_APPROVAL');const r=get(c,req.id),v=r.record;
  if(v.state!=='awaiting_review')deny('BROWSER_RUN_INACTIVE');
  if(req.reviewHash!==v.reviewHash||req.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('BROWSER_APPROVAL_REQUIRED');
  if(quarantined)deny('BROWSER_QUARANTINED');if(active)deny('BROWSER_BUSY');
  active=true;v.state='running';r.controller=new AbortController();
  try{
   const out=await render(binary,v.manifest.document,timeoutMs,r.controller.signal);
   if(out.uncertain){quarantined=true;v.state='uncertain';v.error=out.error;}
   else if(r.controller.signal.aborted){v.state='cancelled';}
   else if(out.error){v.state='failed';v.error=out.error;}
   else if(now()>=v.expiresAt){v.state='failed';v.error='BROWSER_EXPIRED';}
   else{const body={schema:'eternyx-browser-receipt-v1',reviewHash:v.reviewHash,htmlHash:v.manifest.htmlHash,evidence:out.evidence,externalNavigation:false};v.result={...body,resultHash:hash(body)};v.state='completed';}
  }catch{v.state='failed';v.error='BROWSER_FAILED';}
  finally{r.controller=null;active=false;}
  return view(r);
 }
 function cancel(c,id){const r=get(c,id);if(r.record.state==='awaiting_review')r.record.state='cancelled';else if(r.record.state==='running'){r.record.state='cancelling';r.controller.abort();}else if(r.record.state!=='cancelling')deny('BROWSER_RUN_INACTIVE');return view(r);}
 function verify(c,id,receipt){const v=get(c,id).record;return v.state==='completed'&&isDeepStrictEqual(receipt,v.result)&&validEvidence(v.manifest.document,receipt.evidence);}
 return Object.freeze({prepare,execute,cancel,inspect:(c,id)=>view(get(c,id)),verify,status:c=>{check(c);return {active,quarantined,retained:runs.size};}});
}
