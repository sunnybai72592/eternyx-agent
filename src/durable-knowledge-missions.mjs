import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from './knowledge-mission.mjs';
import {createAdaptiveMissionController,verifyAdaptiveMissionResult} from './adaptive-mission.mjs';
const TTL=300000,MAX=16;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=(v,max=64)=>typeof v==='string'&&v.length<=max&&/^[A-Za-z0-9_-]+$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function encode(v,max){const s=JSON.stringify(v);if(typeof s!=='string'||Buffer.byteLength(s)>max||!same(v,JSON.parse(s)))deny('DURABLE_KNOWLEDGE_LIMIT');return s;}
function parse(s){try{return JSON.parse(s);}catch{deny('DURABLE_KNOWLEDGE_INTEGRITY');}}
const terminal=new Set(['completed','failed','invalidated','cancelled','expired','interrupted']);
// Only same-host trusted private stores. PID reuse is intentionally fail-closed.
function processAbsent(pid){try{process.kill(pid,0);return false;}catch(e){if(e.code==='ESRCH')return true;throw Error('DURABLE_KNOWLEDGE_OWNER_UNCERTAIN');}}
export function openDurableKnowledgeMissions(path,options){return openDurableMissions(path,options,false);}
export function openDurableAdaptiveMissions(path,options){return openDurableMissions(path,options,true);}
export function verifyDurableAdaptiveResult(manifest,result){
 try{
  if(manifest.schema!=='eternyx-durable-adaptive-v1'||!verifyAdaptiveMissionResult(manifest.mission,result.missionResult))return false;
  const body={schema:'eternyx-durable-adaptive-result-v1',reviewHash:hash(manifest),missionResult:result.missionResult,externalActions:false};
  return same({...body,resultHash:hash(body)},result);
 }catch{return false;}
}
function openDurableMissions(path,{mode='locked',memoryStore,scope,clock=Date.now}={},adaptive){
 const APP=adaptive?1163152219:1163152205;
 const createController=adaptive?createAdaptiveMissionController:createKnowledgeMissionController;
 const verifyResult=adaptive?verifyAdaptiveMissionResult:verifyKnowledgeMissionResult;
 const reviewSchema=adaptive?'eternyx-durable-adaptive-v1':'eternyx-durable-knowledge-v1';
 const resultSchema=adaptive?'eternyx-durable-adaptive-result-v1':'eternyx-durable-knowledge-result-v1';
 if(mode!=='offline-review')deny('DURABLE_KNOWLEDGE_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('DURABLE_KNOWLEDGE_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant};
 try{if(!lstatSync(path).isFile())deny('DURABLE_KNOWLEDGE_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false,active=null;
 function tx(fn){if(closed)deny('DURABLE_KNOWLEDGE_CLOSED');db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&v===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('DURABLE_KNOWLEDGE_FOREIGN_DB');
    db.exec("CREATE TABLE mission_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE mission_runs(event_id TEXT PRIMARY KEY,request TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','running','completed','failed','invalidated','cancelled','expired','interrupted')),claim_id TEXT,owner_pid INTEGER,result TEXT) STRICT; PRAGMA user_version=1;");db.exec('PRAGMA application_id='+APP);
    db.prepare('INSERT INTO mission_meta VALUES(1,?,0)').run(JSON.stringify(owner));
   }else if(app!==APP||v!==1)deny('DURABLE_KNOWLEDGE_FOREIGN_DB');
   if(!same(parse(db.prepare('SELECT scope FROM mission_meta WHERE id=1').get()?.scope),owner))deny('DURABLE_KNOWLEDGE_SCOPE');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('DURABLE_KNOWLEDGE_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){const t=clock(),m=db.prepare('SELECT last_ms FROM mission_meta WHERE id=1').get();if(!m||!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<m.last_ms)deny('INVALID_CLOCK');db.prepare('UPDATE mission_meta SET last_ms=? WHERE id=1').run(t);return t;}
 function compile(input){
  const child=createController({mode:'offline-review',memoryStore,scope:owner,clock:()=>0});
  try{const p=child.prepare(input);if(p.state!=='awaiting_review')deny('DURABLE_ADAPTIVE_NOT_EXECUTABLE');return p.manifest;}finally{child.close();}
 }
 function receipt(m,result){
  const body={schema:resultSchema,reviewHash:hash(m),missionResult:result,externalActions:false};
  return {...body,resultHash:hash(body)};
 }
 function checked(){
  const rows=db.prepare('SELECT * FROM mission_runs ORDER BY rowid LIMIT 17').all();
  if(rows.length>MAX)deny('DURABLE_KNOWLEDGE_INTEGRITY');
  let running=0;
  return rows.map(r=>{
   const input=parse(r.request),m=parse(r.manifest),result=r.result===null?null:parse(r.result);
   if(!exact(m,['schema','scope','eventId','requestHash','createdAt','expiresAt','mission'])||m.schema!==reviewSchema||!same(m.scope,owner)||m.eventId!==r.event_id||input.eventId!==r.event_id||m.requestHash!==hash(input)||m.mission?.eventId!==r.event_id||!same(m.mission.scope,owner)||!integer(m.createdAt,0,Number.MAX_SAFE_INTEGER-TTL)||m.expiresAt!==m.createdAt+TTL||hash(m)!==r.review_hash||(r.state==='completed')!==(result!==null))deny('DURABLE_KNOWLEDGE_INTEGRITY');
   if(r.state==='running'){
    if(++running>1||!integer(r.owner_pid,1,2147483647)||typeof r.claim_id!=='string'||! /^[0-9a-f-]{36}$/.test(r.claim_id))deny('DURABLE_KNOWLEDGE_INTEGRITY');
   }else if(r.owner_pid!==null||r.claim_id!==null)deny('DURABLE_KNOWLEDGE_INTEGRITY');
   if(result&&(!verifyResult(m.mission,result.missionResult)||!same(receipt(m,result.missionResult),result)))deny('DURABLE_KNOWLEDGE_RESULT');
   return {eventId:r.event_id,input,manifest:m,reviewHash:r.review_hash,state:r.state,claimId:r.claim_id,ownerPid:r.owner_pid,result};
  });
 }
 function refresh(t){
  const rows=checked();
  for(const r of rows)if(r.state==='awaiting_review'&&t>=r.manifest.expiresAt){
   db.prepare("UPDATE mission_runs SET state='expired' WHERE event_id=?").run(r.eventId);r.state='expired';
  }
  return rows;
 }
 const publicView=({input,claimId,ownerPid,...r})=>structuredClone(r);
 function outcome(fn){const r=tx(fn);if(r.error)deny(r.error);return r.record;}
 function prepare(input){
  const copy=structuredClone(input),serialized=encode(copy,65536);
  return outcome(()=>{
   const t=now(),rows=refresh(t),existing=rows.find(r=>r.eventId===copy?.eventId);
   if(existing)return same(existing.input,copy)?{record:publicView(existing)}:{error:'DURABLE_KNOWLEDGE_EVENT_CONFLICT'};
   if(rows.length>=MAX)return {error:'DURABLE_KNOWLEDGE_CAPACITY'};
   const mission=compile(copy),manifest={schema:reviewSchema,scope:owner,eventId:copy.eventId,requestHash:hash(copy),createdAt:t,expiresAt:t+TTL,mission};
   db.prepare("INSERT INTO mission_runs VALUES(?,?,?,?,'awaiting_review',NULL,NULL,NULL)").run(copy.eventId,serialized,encode(manifest,adaptive?262144:131072),hash(manifest));
   return {record:publicView(checked().find(r=>r.eventId===copy.eventId))};
  });
 }
 async function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation'])||!label(req.eventId,24))deny('DURABLE_KNOWLEDGE_APPROVAL');
  let child=null;
  const claim=outcome(()=>{
   const t=now(),rows=refresh(t),r=rows.find(x=>x.eventId===req.eventId);
   if(!r||r.state!=='awaiting_review')return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {error:'DURABLE_KNOWLEDGE_APPROVAL'};
   if(active||rows.some(x=>x.state==='running'))return {error:'DURABLE_KNOWLEDGE_BUSY'};
   let p;
   try{
    child=createController({mode:'offline-review',memoryStore,scope:owner,clock:()=>clock()});
    p=child.prepare(r.input);
    if(p.state!=='awaiting_review'||!same(p.manifest,r.manifest.mission))throw Error('STALE');
   }catch{
    child?.close();child=null;
    db.prepare("UPDATE mission_runs SET state='invalidated' WHERE event_id=?").run(r.eventId);
    return {record:{terminal:publicView(checked().find(x=>x.eventId===r.eventId))}};
   }
   const started=now();
   if(started>=r.manifest.expiresAt){child.close();child=null;refresh(started);return {error:'DURABLE_KNOWLEDGE_INACTIVE'};}
   const id=randomUUID();
   db.prepare("UPDATE mission_runs SET state='running',claim_id=?,owner_pid=? WHERE event_id=?").run(id,process.pid,r.eventId);
   return {record:{id,review:p,manifest:r.manifest,eventId:r.eventId}};
  });
  if(claim.terminal)return claim.terminal;
  active={eventId:claim.eventId,child};
  try{
   let done;
   try{done=await child.execute({eventId:claim.eventId,reviewHash:claim.review.reviewHash,confirmation:'APPROVE '+claim.review.reviewHash});}
   catch{done={state:'failed',result:null};}
   return tx(()=>{
    const t=now(),r=checked().find(x=>x.eventId===claim.eventId);
    if(!r||r.state!=='running'||r.claimId!==claim.id||r.ownerPid!==process.pid)deny('DURABLE_KNOWLEDGE_CLAIM_LOST');
    let state=terminal.has(done.state)&&done.state!=='interrupted'?done.state:'failed',result=null;
    if(state==='completed'){
     if(t>=r.manifest.expiresAt)state='expired';
     else if(!verifyResult(r.manifest.mission,done.result))state='failed';
     else result=receipt(r.manifest,done.result);
    }
    db.prepare('UPDATE mission_runs SET state=?,claim_id=NULL,owner_pid=NULL,result=? WHERE event_id=?').run(state,result?encode(result,262144):null,r.eventId);
    return publicView(checked().find(x=>x.eventId===r.eventId));
   });
  }finally{try{child.close();}finally{active=null;}}
 }
 function cancel(eventId){
  return outcome(()=>{const rows=refresh(now()),r=rows.find(x=>x.eventId===eventId);if(!r||r.state!=='awaiting_review')return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   db.prepare("UPDATE mission_runs SET state='cancelled' WHERE event_id=?").run(eventId);return {record:publicView(checked().find(x=>x.eventId===eventId))};});
 }
 function recover(req){
  if(!exact(req,['eventId','confirmation'])||!label(req.eventId,24)||req.confirmation!=='MARK_DEAD_OWNER_INTERRUPTED')deny('DURABLE_KNOWLEDGE_RECOVERY_APPROVAL');
  return outcome(()=>{
   const rows=refresh(now()),r=rows.find(x=>x.eventId===req.eventId);
   if(!r||r.state!=='running')return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   if(active||!processAbsent(r.ownerPid))return {error:'DURABLE_KNOWLEDGE_OWNER_LIVE'};
   db.prepare("UPDATE mission_runs SET state='interrupted',claim_id=NULL,owner_pid=NULL WHERE event_id=?").run(r.eventId);
   return {record:publicView(checked().find(x=>x.eventId===r.eventId))};
  });
 }
 function list(){return tx(()=>refresh(now()).map(publicView));}
 function inspect(eventId){return outcome(()=>{const r=refresh(now()).find(x=>x.eventId===eventId);return r?{record:publicView(r)}:{error:'DURABLE_KNOWLEDGE_INACTIVE'};});}
 function close(){if(active)deny('DURABLE_KNOWLEDGE_BUSY');if(!closed){db.close();closed=true;}}
 return Object.freeze({prepare,execute,cancel,recover,list,inspect,close});
}
