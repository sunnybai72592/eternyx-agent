import {createHash} from 'node:crypto';
import {lstatSync,realpathSync,openSync,closeSync,constants} from 'node:fs';
import {dirname,basename,join,relative,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSpecialistPortfolio,specialistCatalog} from './specialist-portfolio.mjs';
import {openDurableSpecialistMissions,SPECIALIST_RETENTION_CONSENT,verifyDurableSpecialistResult} from './durable-knowledge-missions.mjs';
const scope={actor:'local-operator',tenant:'local'};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,24}$/.test(v);
const deny=c=>{throw Error(c);};
const summary=r=>({eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,expiresAt:r.manifest.expiresAt,allocation:r.manifest.mission.decision.best,resultHash:r.result?.resultHash??null});
export function privateSpecialistBrowserPath(value){
 if(typeof process.getuid!=='function'||typeof value!=='string'||!isAbsolute(value)||value.includes('\0'))deny('SPECIALIST_BROWSER_PRIVATE_PATH');
 const parent=realpathSync(dirname(value)),path=join(parent,basename(value)),root=realpathSync(fileURLToPath(new URL('..',import.meta.url))),rel=relative(root,path),s=lstatSync(parent);
 if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))||!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0)deny('SPECIALIST_BROWSER_PRIVATE_PATH');
 let st;try{st=lstatSync(path);}catch(e){if(e.code!=='ENOENT')throw e;}
 if(st&&(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o077)!==0))deny('SPECIALIST_BROWSER_PRIVATE_PATH');
 return {path,stat:st??null};
}
export function createSpecialistBrowser({path,memoryStore,clock=Date.now}){
 if(!memoryStore||typeof memoryStore.scope!=='function')deny('SPECIALIST_BROWSER_MEMORY_REQUIRED');
 const f=privateSpecialistBrowserPath(path);
 if(!f.stat){const fd=openSync(f.path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|(constants.O_NOFOLLOW??0),0o600);closeSync(fd);}
 privateSpecialistBrowserPath(f.path);
 const store=openDurableSpecialistMissions(f.path,{mode:'offline-review',memoryStore,scope,clock});
 let closed=false,active=null;
 function preview(input){
  const h=createSpecialistPortfolio({mode:'offline-review',memoryStore,scope,clock});
  try{const p=h.prepare(input);return {state:p.state,manifest:p.manifest,reviewHash:p.reviewHash,retentionHash:hash({manifest:p.manifest,retentionConsent:SPECIALIST_RETENTION_CONSENT}),retained:false,executionAuthorized:false};}finally{h.close();}
 }
 async function handle(action,body){
  if(closed)deny('SPECIALIST_BROWSER_CLOSED');
  if(action==='catalog'&&exact(body,[]))return {specialists:specialistCatalog(),retentionPlaintext:true,capacity:16,externalActions:false};
  if(action==='sources'&&exact(body,[]))return {records:memoryStore.scope(scope).list().map(({id,revision,kind,title})=>({id,revision,kind,title}))};
  if(action==='list'&&exact(body,[]))return {records:store.list().map(summary)};
  if(action==='preview'&&exact(body,['input']))return preview(body.input);
  if(action==='retain'&&exact(body,['input','reviewHash','confirmation'])){
   const p=preview(body.input);
   if(p.state!=='awaiting_review'||body.reviewHash!==p.reviewHash||body.confirmation!=='RETAIN '+p.retentionHash)deny('SPECIALIST_BROWSER_APPROVAL');
   return store.prepare({...body.input,retentionConsent:SPECIALIST_RETENTION_CONSENT},p.reviewHash);
  }
  if(!label(body?.eventId))deny('SPECIALIST_BROWSER_REQUEST');
  if(action==='inspect'&&exact(body,['eventId']))return store.inspect(body.eventId);
  if(action==='assess'&&exact(body,['eventId']))return store.assess(body.eventId);
  if(action==='verify'&&exact(body,['eventId'])){
   const r=store.inspect(body.eventId);
   if(r.state!=='completed'||!verifyDurableSpecialistResult(r.manifest,r.result))deny('SPECIALIST_BROWSER_INACTIVE');
   return {...store.verifyReceipt(r.eventId,r.result),resultHash:r.result.resultHash,authenticityVerified:false};
  }
  if(!['execute','cancel','recover'].includes(action)||!exact(body,['eventId','reviewHash','confirmation']))deny('SPECIALIST_BROWSER_REQUEST');
  const r=store.inspect(body.eventId),verb={execute:'APPROVE',cancel:'CANCEL',recover:'RECOVER'}[action];
  if(r.reviewHash!==body.reviewHash||body.confirmation!==verb+' '+r.reviewHash)deny('SPECIALIST_BROWSER_APPROVAL');
  if(r.state!==(action==='recover'?'running':'awaiting_review'))deny('SPECIALIST_BROWSER_INACTIVE');
  if(action==='cancel')return store.cancel(r.eventId);
  if(action==='recover')return store.recover({eventId:r.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'});
  if(active)deny('SPECIALIST_BROWSER_BUSY');
  active=store.execute(body);
  try{return await active;}finally{active=null;}
 }
 async function close(){closed=true;try{await active;}catch{}finally{store.close();}}
 return Object.freeze({handle,close});
}
