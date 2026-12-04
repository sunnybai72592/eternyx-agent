import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {createOperationalWorkflow,verifyOperationalWorkflow} from './operational-workflow.mjs';
const APP=1163152728,TTL=300000;
const deny=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function encode(v,limit){
 const s=JSON.stringify(v);
 if(typeof s!=='string'||Buffer.byteLength(s)>limit||!isDeepStrictEqual(v,JSON.parse(s)))deny('CYCLE_PAYLOAD_LIMIT');
 return s;
}
function compare(previous,current){
 const before=new Map((previous?.workflow.collective.drafts??[]).map(d=>[d.id,d]));
 const after=new Map(current.collective.drafts.map(d=>[d.id,d]));
 const changes=[];
 for(const id of [...new Set([...before.keys(),...after.keys()])].sort()){
  const a=before.get(id),b=after.get(id);
  // Compare specific references, not unrelated changes to source-wide digests.
  const detail=d=>d&&{priority:d.priority,references:d.references};
  changes.push({id,state:!a?(previous?'newly_reported':'initial_finding'):!b?'not_reported_in_current_snapshot':isDeepStrictEqual(detail(a),detail(b))?'unchanged':'changed',
   previousEvidenceHash:a?.evidenceHash??null,currentEvidenceHash:b?.evidenceHash??null});
 }
 return changes;
}
function resultFor(manifest,workflow,previous){
 const body={schema:'eternyx-operating-cycle-result-v1',reviewHash:hash(manifest),previousResultHash:previous?.resultHash??null,workflow,
  changes:compare(previous,workflow),sourceAuthenticityVerified:false,remediationVerified:false,externalActions:false,scheduled:false};
 return {...body,resultHash:hash(body)};
}
// Trusted single-scope local store. Analysis is pure and commits atomically
// with its receipt, so an interrupted transaction has no external side effects.
export function openOperatingCycles(path,{mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('CYCLE_STORE_LOCKED');
 if(!exact(scope,['actor','tenant','businessId','sellerId','assetId'])||!Object.values(scope).every(label)||typeof clock!=='function'||typeof path!=='string'||!isAbsolute(path)||path.includes('\0'))deny('INVALID_CYCLE_CONFIG');
 const owner=Object.fromEntries(['actor','tenant','businessId','sellerId','assetId'].map(k=>[k,scope[k]])),domain={businessId:owner.businessId,sellerId:owner.sellerId,assetId:owner.assetId};
 try{if(!lstatSync(path).isFile())deny('INVALID_CYCLE_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function tx(fn){if(closed)deny('CYCLE_STORE_CLOSED');db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_CYCLE_DATABASE');
    db.exec("CREATE TABLE cycle_meta(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, last_ms INTEGER NOT NULL) STRICT; CREATE TABLE cycles(seq INTEGER PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','completed','expired','cancelled')),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,result TEXT) STRICT; PRAGMA application_id=1163152728; PRAGMA user_version=1;");
    db.prepare('INSERT INTO cycle_meta VALUES(1,?,0)').run(JSON.stringify(owner));
   }else if(app!==APP||version!==1)deny('FOREIGN_CYCLE_DATABASE');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('CYCLE_DATABASE_INTEGRITY');
   if(db.prepare('SELECT scope FROM cycle_meta WHERE id=1').get()?.scope!==JSON.stringify(owner))deny('CYCLE_SCOPE_DENIED');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),last=db.prepare('SELECT last_ms FROM cycle_meta WHERE id=1').get().last_ms;
  if(!Number.isSafeInteger(t)||t<last||t<0||t>Number.MAX_SAFE_INTEGER-TTL)deny('INVALID_CLOCK');
  db.prepare('UPDATE cycle_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function expire(t){db.prepare("UPDATE cycles SET state='expired' WHERE state='awaiting_review' AND expires_at<=?").run(t);}
 function inputFor(m){return {snapshots:m.workflow.collective.evidence,allocation:m.workflow.allocation};}
 function checkedHistory(){
  const rows=db.prepare('SELECT * FROM cycles ORDER BY seq').all();
  if(rows.length>16)deny('CYCLE_CAPACITY');
  let prior=null;
  return rows.map((r,i)=>{
   const m=JSON.parse(r.manifest);
   if(!exact(m,['schema','scope','eventId','sequence','previousResultHash','workflow'])||m.schema!=='eternyx-operating-cycle-v1'||!isDeepStrictEqual(m.scope,owner)||m.eventId!==r.event_id||m.sequence!==r.seq||r.seq!==i+1||m.previousResultHash!==(prior?.resultHash??null)||hash(m)!==r.review_hash||
    !Number.isSafeInteger(r.created_at)||r.created_at<0||r.expires_at!==r.created_at+TTL||(r.state==='completed')!==(r.result!==null))deny('CYCLE_RECORD_INTEGRITY');
   const input=inputFor(m),w=createOperationalWorkflow({mode:'offline-review',scope:domain,input,clock:()=>0});
   if(!isDeepStrictEqual(w.review().manifest,m.workflow))deny('CYCLE_RECORD_INTEGRITY');
   const result=r.result===null?null:JSON.parse(r.result);
   if(result!==null){
    if(!verifyOperationalWorkflow(domain,input,result.workflow)||!isDeepStrictEqual(resultFor(m,result.workflow,prior),result))deny('CYCLE_RESULT_INTEGRITY');
    prior=result;
   }
   return {eventId:r.event_id,sequence:r.seq,manifest:m,reviewHash:r.review_hash,state:r.state,createdAt:r.created_at,expiresAt:r.expires_at,result};
  });
 }
 // Expected admission denials commit expiry and the observed clock high-water.
 // Unexpected integrity or database errors still roll back the transaction.
 function outcome(fn){const r=tx(fn);if(r.error)deny(r.error);return r.record;}
 function submit(req){
  if(!exact(req,['eventId','input'])||!label(req.eventId))deny('INVALID_CYCLE_REQUEST');
  const input=structuredClone(req.input);encode(input,65536);
  const w=createOperationalWorkflow({mode:'offline-review',scope:domain,input,clock:()=>0}),workflow=w.review().manifest;
  return outcome(()=>{
   const t=now();expire(t);const history=checkedHistory(),existing=history.find(r=>r.eventId===req.eventId);
   if(existing){if(!isDeepStrictEqual(existing.manifest.workflow,workflow))return {error:'CYCLE_EVENT_CONFLICT'};return {record:existing};}
   if(history.some(r=>r.state==='awaiting_review'))return {error:'CYCLE_REVIEW_PENDING'};
   if(history.length>=16)return {error:'CYCLE_CAPACITY'};
   const prior=history.filter(r=>r.state==='completed').at(-1)?.result??null;
   const manifest={schema:'eternyx-operating-cycle-v1',scope:owner,eventId:req.eventId,sequence:history.length+1,previousResultHash:prior?.resultHash??null,workflow};
   db.prepare("INSERT INTO cycles(seq,event_id,manifest,review_hash,state,created_at,expires_at,result) VALUES(?,?,?,?,'awaiting_review',?,?,NULL)").run(manifest.sequence,req.eventId,encode(manifest,131072),hash(manifest),t,t+TTL);
   return {record:checkedHistory().at(-1)};
  });
 }
 function analyze(req){
  if(!exact(req,['eventId','reviewHash','confirmation'])||!label(req.eventId))deny('INVALID_CYCLE_APPROVAL');
  return outcome(()=>{
   const t=now();expire(t);const history=checkedHistory(),r=history.find(x=>x.eventId===req.eventId);
   if(!r||r.state!=='awaiting_review')return {error:'CYCLE_INACTIVE'};
   if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {error:'CYCLE_APPROVAL_REQUIRED'};
   const input=inputFor(r.manifest),w=createOperationalWorkflow({mode:'offline-review',scope:domain,input,clock:()=>0}),workflow=w.analyze('APPROVE '+w.review().reviewHash);
   if(!verifyOperationalWorkflow(domain,input,workflow))deny('CYCLE_RESULT_INTEGRITY');
   const prior=history.filter(x=>x.state==='completed').at(-1)?.result??null;
   const result=resultFor(r.manifest,workflow,prior),finished=now();
   if(finished>=r.expiresAt){expire(finished);return {error:'CYCLE_REVIEW_EXPIRED'};}
   db.prepare("UPDATE cycles SET state='completed',result=? WHERE event_id=? AND state='awaiting_review'").run(encode(result,524288),r.eventId);
   return {record:checkedHistory().find(x=>x.eventId===r.eventId)};
  });
 }
 function cancel(eventId){
  return outcome(()=>{expire(now());const r=checkedHistory().find(x=>x.eventId===eventId);if(!r||r.state!=='awaiting_review')return {error:'CYCLE_INACTIVE'};
   db.prepare("UPDATE cycles SET state='cancelled' WHERE event_id=?").run(eventId);return {record:checkedHistory().find(x=>x.eventId===eventId)};});
 }
 function list(){return tx(()=>{expire(now());return checkedHistory();});}
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({scope:()=>structuredClone(owner),submit,analyze,cancel,list,close});
}
