import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';
import {analyzeCognitiveStrategy} from './unified-cognitive-strategy.mjs';
const APP=0x45544348,TTL=300000,MAX=32;
export const RETENTION_CONSENT='RETAIN_SELECTED_COGNITIVE_EVIDENCE_LOCALLY';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function jsonCopy(v,max){
 let c,s;try{c=structuredClone(v);s=JSON.stringify(c);}catch{deny('COGNITIVE_MEMORY_INVALID_DATA');}
 if(typeof s!=='string'||Buffer.byteLength(s)>max||!same(c,JSON.parse(s)))deny('COGNITIVE_MEMORY_INVALID_DATA');return c;
}
function parse(s,max){
 if(typeof s!=='string'||Buffer.byteLength(s)>max)deny('COGNITIVE_MEMORY_INTEGRITY');
 try{return JSON.parse(s);}catch{deny('COGNITIVE_MEMORY_INTEGRITY');}
}
const sortRecords=records=>records.sort((a,b)=>cmp(a.id,b.id));
function receipt(manifest,report,completedAt){
 const body={schema:'eternyx-cognitive-memory-receipt-v1',reviewHash:hash(manifest),completedAt,report};
 return {...body,resultHash:hash(body)};
}
export function openCognitiveMemory(path,{mode='locked',scope,memoryStore,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COGNITIVE_MEMORY_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('COGNITIVE_MEMORY_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},memory=memoryStore.scope(owner);
 try{if(!lstatSync(path).isFile())deny('COGNITIVE_MEMORY_INVALID_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});let closed=false;
 function tx(fn){
  if(closed)deny('COGNITIVE_MEMORY_CLOSED');db.exec('BEGIN IMMEDIATE');
  try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}
 }
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&v===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('COGNITIVE_MEMORY_FOREIGN_DB');
    db.exec("CREATE TABLE cognitive_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE cognitive_reviews(event_id TEXT PRIMARY KEY,manifest TEXT,snapshot TEXT,review_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','completed','cancelled','expired','invalidated','purged')),result TEXT) STRICT; PRAGMA application_id="+APP+"; PRAGMA user_version=1;");
    db.prepare('INSERT INTO cognitive_meta VALUES(1,?,0)').run(JSON.stringify(owner));
   }else if(app!==APP||v!==1)deny('COGNITIVE_MEMORY_FOREIGN_DB');
   const m=db.prepare('SELECT * FROM cognitive_meta WHERE id=1').get();
   if(!m||!same(parse(m.scope,1024),owner))deny('COGNITIVE_MEMORY_SCOPE_DENIED');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('COGNITIVE_MEMORY_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),m=db.prepare('SELECT last_ms FROM cognitive_meta WHERE id=1').get();
  if(!m||!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<m.last_ms)deny('COGNITIVE_MEMORY_INVALID_CLOCK');
  db.prepare('UPDATE cognitive_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function operation(fn){
  const result=tx(()=>{const t=now();db.prepare("UPDATE cognitive_reviews SET state='expired' WHERE state='awaiting_review' AND expires_at<=?").run(t);return fn(t);});
  if(result?.denial)deny(result.denial);return result;
 }
 function row(id){if(!label(id))return null;return db.prepare('SELECT * FROM cognitive_reviews WHERE event_id=?').get(id);}
 function live(refs,consent=CONTEXT_CONSENT){return sortRecords(JSON.parse(resolveSelectedMemory(memory,refs,consent)));}
 function validate(r,t){
  if(!r||!label(r.event_id)||!digest(r.review_hash)||!int(r.created_at,0,t)||r.expires_at!==r.created_at+TTL)deny('COGNITIVE_MEMORY_INTEGRITY');
  const base={eventId:r.event_id,reviewHash:r.review_hash,createdAt:r.created_at,expiresAt:r.expires_at,state:r.state};
  if(r.state==='purged'){
   if(r.manifest!==null||r.snapshot!==null||r.result!==null)deny('COGNITIVE_MEMORY_INTEGRITY');
   return {view:{...base,manifest:null,result:null,historicalVerification:'purged'},report:null,records:null};
  }
  if(r.state==='awaiting_review'&&t>=r.expires_at||r.state==='expired'&&t<r.expires_at)deny('COGNITIVE_MEMORY_INTEGRITY');
  const manifest=parse(r.manifest,131072),records=parse(r.snapshot,4096);
  if(!exact(manifest,['schema','scope','eventId','refs','problem','sources','snapshotHash','retentionConsent','externalActions'])||manifest.schema!=='eternyx-cognitive-memory-review-v1'||!same(manifest.scope,owner)||manifest.eventId!==r.event_id||manifest.retentionConsent!==RETENTION_CONSENT||manifest.externalActions!==false||hash(manifest)!==r.review_hash||hash(records)!==manifest.snapshotHash)deny('COGNITIVE_MEMORY_INTEGRITY');
  const report=analyzeCognitiveStrategy(manifest.problem,records);
  if(!same(manifest.refs,records.map(({id,revision})=>({id,revision})))||!same(manifest.sources,report.knowledge.sources))deny('COGNITIVE_MEMORY_INTEGRITY');
  const result=r.result===null?null:parse(r.result,262144);
  if((r.state==='completed')!==(result!==null))deny('COGNITIVE_MEMORY_INTEGRITY');
  if(result&&(!int(result.completedAt,r.created_at,Math.min(t,r.expires_at-1))||!same(result,receipt(manifest,report,result.completedAt))))deny('COGNITIVE_MEMORY_INTEGRITY');
  return {view:{...base,manifest,result,historicalVerification:result?'recomputed_from_retained_snapshot':'no_completed_result'},report,records};
 }
 function current(e){
  if(!e.records)return 'purged';
  try{return same(live(e.view.manifest.refs),e.records)?'matches_reviewed_snapshot':'stale_or_unavailable';}catch{return 'stale_or_unavailable';}
 }
 function prepare(req){
  if(!exact(req,['eventId','refs','problem','consent','retentionConsent'])||!label(req.eventId))deny('COGNITIVE_MEMORY_INVALID_REQUEST');
  if(req.retentionConsent!==RETENTION_CONSENT)deny('COGNITIVE_MEMORY_RETENTION_CONSENT_REQUIRED');
  const problem=jsonCopy(req.problem,65536);
  return operation(t=>{
   const old=row(req.eventId);
   if(old?.state==='purged')return {denial:'COGNITIVE_MEMORY_EVENT_PURGED'};
   const records=live(req.refs,req.consent),report=analyzeCognitiveStrategy(problem,records),refs=records.map(({id,revision})=>({id,revision}));
   const manifest={schema:'eternyx-cognitive-memory-review-v1',scope:owner,eventId:req.eventId,refs,problem,sources:report.knowledge.sources,snapshotHash:hash(records),retentionConsent:RETENTION_CONSENT,externalActions:false};
   const reviewHash=hash(manifest);
   if(old){const e=validate(old,t);if(old.review_hash!==reviewHash)return {denial:'COGNITIVE_MEMORY_EVENT_CONFLICT'};return e.view;}
   if(db.prepare('SELECT count(*) AS n FROM cognitive_reviews').get().n>=MAX)return {denial:'COGNITIVE_MEMORY_CAPACITY'};
   db.prepare("INSERT INTO cognitive_reviews VALUES(?,?,?,?,?,?,'awaiting_review',NULL)").run(req.eventId,JSON.stringify(manifest),JSON.stringify(records),reviewHash,t,t+TTL);
   return validate(row(req.eventId),t).view;
  });
 }
 function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('COGNITIVE_MEMORY_INVALID_APPROVAL');
  return operation(t=>{
   const r=row(req.eventId);if(!r)return {denial:'COGNITIVE_MEMORY_UNKNOWN_EVENT'};
   const e=validate(r,t);
   if(r.state!=='awaiting_review')return {denial:'COGNITIVE_MEMORY_INACTIVE'};
   if(req.reviewHash!==r.review_hash||req.confirmation!=='APPROVE '+r.review_hash)return {denial:'COGNITIVE_MEMORY_APPROVAL_REQUIRED'};
   if(current(e)!=='matches_reviewed_snapshot'){
    db.prepare("UPDATE cognitive_reviews SET state='invalidated' WHERE event_id=?").run(r.event_id);
    return {denial:'COGNITIVE_MEMORY_STALE'};
   }
   const completedAt=now();
   if(completedAt>=r.expires_at){db.prepare("UPDATE cognitive_reviews SET state='expired' WHERE event_id=?").run(r.event_id);return {denial:'COGNITIVE_MEMORY_INACTIVE'};}
   const result=receipt(e.view.manifest,e.report,completedAt);
   db.prepare("UPDATE cognitive_reviews SET state='completed',result=? WHERE event_id=?").run(JSON.stringify(result),r.event_id);
   return validate(row(r.event_id),completedAt).view;
  });
 }
 function inspect(id){
  return operation(t=>{const r=row(id);if(!r)return {denial:'COGNITIVE_MEMORY_UNKNOWN_EVENT'};const e=validate(r,t);return {...e.view,currentEvidence:current(e)};});
 }
 function list(){
  return operation(t=>{
   const rows=db.prepare('SELECT * FROM cognitive_reviews ORDER BY created_at,event_id LIMIT 33').all();
   if(rows.length>MAX)deny('COGNITIVE_MEMORY_INTEGRITY');
   return rows.map(r=>{const e=validate(r,t);return {eventId:r.event_id,state:r.state,reviewHash:r.review_hash,decision:e.view.result?.report.state??null,selected:e.view.result?.report.strategy?.best?.selected??[],currentEvidence:current(e),historicalVerification:e.view.historicalVerification};});
  });
 }
 function cancel(id){
  return operation(t=>{const r=row(id);if(!r)return {denial:'COGNITIVE_MEMORY_UNKNOWN_EVENT'};validate(r,t);if(r.state!=='awaiting_review')return {denial:'COGNITIVE_MEMORY_INACTIVE'};
   db.prepare("UPDATE cognitive_reviews SET state='cancelled' WHERE event_id=?").run(id);return validate(row(id),t).view;});
 }
 function purge(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('COGNITIVE_MEMORY_INVALID_PURGE');
  return operation(t=>{
   const r=row(req.eventId);if(!r)return {denial:'COGNITIVE_MEMORY_UNKNOWN_EVENT'};
   // Explicit deletion is possible even if the retained report is damaged.
   if(req.reviewHash!==r.review_hash||req.confirmation!=='PURGE '+r.review_hash)return {denial:'COGNITIVE_MEMORY_PURGE_REQUIRED'};
   db.prepare("UPDATE cognitive_reviews SET state='purged',manifest=NULL,snapshot=NULL,result=NULL WHERE event_id=?").run(r.event_id);
   return validate(row(r.event_id),t).view;
  });
 }
 function verifyReceipt(id,result){
  const r=inspect(id);return {historical:r.state==='completed'&&same(r.result,result),currentEvidence:r.currentEvidence};
 }
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({prepare,execute,inspect,list,cancel,purge,verifyReceipt,close});
}
