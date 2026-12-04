import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {createConnectorRegistry} from './connector-sdk.mjs';
const APP=1163152741,TTL=300000;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v)&&!['__proto__','constructor','prototype'].includes(v);
const integer=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function copy(v,max){
 let s,c;try{c=structuredClone(v);s=JSON.stringify(c);}catch{deny('DURABLE_CONNECTOR_INVALID_JSON');}
 if(typeof s!=='string'||Buffer.byteLength(s)>max)deny('DURABLE_CONNECTOR_INPUT_LIMIT');
 const p=JSON.parse(s);if(!isDeepStrictEqual(c,p))deny('DURABLE_CONNECTOR_INVALID_JSON');return p;
}
const same=(a,b)=>isDeepStrictEqual(a,b);
// Dedicated one-scope trusted local database. Only the declarative SDK's
// synchronous, side-effect-free projection is supported.
export function openDurableConnectorRegistry(path,{mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-rehearsal')deny('DURABLE_CONNECTOR_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('DURABLE_CONNECTOR_INVALID_CONFIG');
 try{if(!lstatSync(path).isFile())deny('DURABLE_CONNECTOR_INVALID_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const owner={actor:scope.actor,tenant:scope.tenant};
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function tx(fn){if(closed)deny('DURABLE_CONNECTOR_CLOSED');db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('DURABLE_CONNECTOR_FOREIGN_DB');
    db.exec("CREATE TABLE registry_meta(id INTEGER PRIMARY KEY CHECK(id=1),actor TEXT NOT NULL,tenant TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE connector_defs(id TEXT PRIMARY KEY,definition TEXT NOT NULL,definition_hash TEXT NOT NULL,revoked INTEGER NOT NULL CHECK(revoked IN (0,1))) STRICT; CREATE TABLE connector_runs(id TEXT PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,connector_id TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','completed','cancelled','expired','revoked')),result TEXT) STRICT; PRAGMA application_id=1163152741; PRAGMA user_version=1;");
    db.prepare('INSERT INTO registry_meta VALUES(1,?,?,0)').run(owner.actor,owner.tenant);
   }else if(app!==APP||version!==1)deny('DURABLE_CONNECTOR_FOREIGN_DB');
   const meta=db.prepare('SELECT * FROM registry_meta WHERE id=1').get();
   if(!meta||meta.actor!==owner.actor||meta.tenant!==owner.tenant)deny('DURABLE_CONNECTOR_SCOPE_DENIED');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('DURABLE_CONNECTOR_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),p=db.prepare('SELECT last_ms FROM registry_meta WHERE id=1').get().last_ms;
  if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<p)deny('DURABLE_CONNECTOR_INVALID_CLOCK');
  db.prepare('UPDATE registry_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function refresh(t){db.prepare("UPDATE connector_runs SET state='expired' WHERE state='awaiting_review' AND expires_at<=?").run(t);}
 function adapter(d,t){const sdk=createConnectorRegistry({mode:'offline-rehearsal',scope:owner,clock:()=>t});const info=sdk.register(d);return {sdk,info};}
 function definition(id,t){
  const row=db.prepare('SELECT * FROM connector_defs WHERE id=?').get(id);if(!row)deny('DURABLE_CONNECTOR_UNAVAILABLE');
  let d;try{d=JSON.parse(row.definition);}catch{deny('DURABLE_CONNECTOR_INTEGRITY');}
  if(hash(d)!==row.definition_hash||d.id!==row.id)deny('DURABLE_CONNECTOR_INTEGRITY');
  const a=adapter(d,t);if(a.info.snapshotHash!==row.definition_hash)deny('DURABLE_CONNECTOR_INTEGRITY');
  return {...a,row};
 }
 function catalogAt(t){return db.prepare('SELECT id FROM connector_defs ORDER BY id').all().map(({id})=>{const {info,row}=definition(id,t);return {...info,state:row.revoked?'revoked':'available'};});}
 function register(input){
  return tx(()=>{const t=now(),d=copy(input,262144),{info}=adapter(d,t);
   if(db.prepare('SELECT id FROM connector_defs WHERE id=?').get(d.id))deny('DURABLE_CONNECTOR_ALREADY_REGISTERED');
   if(db.prepare('SELECT count(*) AS n FROM connector_defs').get().n>=8)deny('DURABLE_CONNECTOR_CAPACITY');
   db.prepare('INSERT INTO connector_defs VALUES(?,?,?,0)').run(d.id,JSON.stringify(d),info.snapshotHash);return info;});
 }
 function catalog(){return tx(()=>catalogAt(now()));}
 function row(id){if(typeof id!=='string'||id.length!==36)deny('DURABLE_CONNECTOR_RUN_DENIED');const r=db.prepare('SELECT * FROM connector_runs WHERE id=?').get(id);if(!r)deny('DURABLE_CONNECTOR_RUN_DENIED');return r;}
 function evidence(r,t){
  let manifest,result;try{manifest=JSON.parse(r.manifest);result=r.result===null?null:JSON.parse(r.result);}catch{deny('DURABLE_CONNECTOR_INTEGRITY');}
  if(!exact(manifest,['schema','scope','eventId','connectorId','operationId','resourceId','revision','snapshotHash','externalActions'])||
    manifest.eventId!==r.event_id||manifest.connectorId!==r.connector_id||!same(manifest.scope,owner)||hash(manifest)!==r.review_hash||
    !integer(r.created_at,0,Number.MAX_SAFE_INTEGER-TTL)||r.expires_at!==r.created_at+TTL||r.created_at>t||(r.state==='completed')!==(result!==null))deny('DURABLE_CONNECTOR_INTEGRITY');
  const {sdk,row:d}=definition(r.connector_id,t);
  const request={eventId:manifest.eventId,connectorId:manifest.connectorId,operationId:manifest.operationId,resourceId:manifest.resourceId};
  const candidate=sdk.prepare(request);
  // SDK preserves request insertion order in its review hash. Our prepare
  // canonicalizes the four request keys, so recomputation is stable.
  if(!same(candidate.manifest,manifest)||candidate.reviewHash!==r.review_hash||(d.revoked&&r.state==='awaiting_review'))deny('DURABLE_CONNECTOR_INTEGRITY');
  const compute=()=>sdk.execute({id:candidate.id,reviewHash:candidate.reviewHash,confirmation:'APPROVE '+candidate.reviewHash});
  if(result!==null){
   const expected=compute();if(expected.state!=='completed'||!same(expected.result,result)||!sdk.verifyReceipt(candidate.id,result))deny('DURABLE_CONNECTOR_INTEGRITY');
  }
  return {view:{id:r.id,manifest,reviewHash:r.review_hash,state:r.state,createdAt:r.created_at,expiresAt:r.expires_at,result},compute};
 }
 function prepare(input){
  const v=copy(input,4096);
  if(!exact(v,['eventId','connectorId','operationId','resourceId'])||!Object.values(v).every(label))deny('DURABLE_CONNECTOR_INVALID_REQUEST');
  const req={eventId:v.eventId,connectorId:v.connectorId,operationId:v.operationId,resourceId:v.resourceId};
  return tx(()=>{
   const t=now();refresh(t);const {sdk,row:d}=definition(req.connectorId,t);if(d.revoked)deny('DURABLE_CONNECTOR_UNAVAILABLE');
   const candidate=sdk.prepare(req);
   const old=db.prepare('SELECT * FROM connector_runs WHERE event_id=?').get(req.eventId);
   if(old){if(old.review_hash!==candidate.reviewHash)deny('DURABLE_CONNECTOR_EVENT_CONFLICT');return evidence(old,t).view;}
   if(db.prepare('SELECT count(*) AS n FROM connector_runs').get().n>=64)deny('DURABLE_CONNECTOR_RUN_CAPACITY');
   const id=randomUUID();
   db.prepare("INSERT INTO connector_runs VALUES(?,?,?,?,?,?,?,'awaiting_review',NULL)").run(id,req.eventId,req.connectorId,JSON.stringify(candidate.manifest),candidate.reviewHash,t,t+TTL);
   return evidence(row(id),t).view;
  });
 }
 function inspect(id){return tx(()=>{const t=now();refresh(t);return evidence(row(id),t).view;});}
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('DURABLE_CONNECTOR_INVALID_APPROVAL');
  // Expiry is committed even when an execution request is denied. The pure
  // projection and durable result are committed together, with no external I/O.
  const outcome=tx(()=>{
   const t=now();refresh(t);const r=row(req.id),e=evidence(r,t);
   if(r.state!=='awaiting_review')return {denial:'DURABLE_CONNECTOR_RUN_INACTIVE'};
   if(req.reviewHash!==r.review_hash||req.confirmation!=='APPROVE '+r.review_hash)return {denial:'DURABLE_CONNECTOR_APPROVAL_REQUIRED'};
   const done=e.compute();if(done.state!=='completed'||!done.result)deny('DURABLE_CONNECTOR_VERIFICATION_FAILED');
   db.prepare("UPDATE connector_runs SET state='completed',result=? WHERE id=?").run(JSON.stringify(done.result),r.id);
   return {record:evidence(row(r.id),t).view};
  });
  if(outcome.denial)deny(outcome.denial);return outcome.record;
 }
 function revoke(id){return tx(()=>{
  const t=now();refresh(t);definition(id,t);
  db.prepare('UPDATE connector_defs SET revoked=1 WHERE id=?').run(id);
  db.prepare("UPDATE connector_runs SET state='revoked' WHERE connector_id=? AND state='awaiting_review'").run(id);
  return catalogAt(t).find(c=>c.id===id);
 });}
 function cancel(id){return tx(()=>{const t=now();refresh(t);const r=row(id);evidence(r,t);if(r.state!=='awaiting_review')deny('DURABLE_CONNECTOR_RUN_INACTIVE');db.prepare("UPDATE connector_runs SET state='cancelled' WHERE id=?").run(id);return evidence(row(id),t).view;});}
 function verifyReceipt(id,receipt){const r=inspect(id);return r.state==='completed'&&same(r.result,receipt);}
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({register,catalog,prepare,inspect,execute,revoke,cancel,verifyReceipt,close});
}
