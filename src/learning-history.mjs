import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {evaluateHypotheses} from './adaptive-hypothesis.mjs';
const APP=1163152742,TTL=300000,MAX=64;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&!Object.is(v,-0)&&v>=a&&v<=b;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const same=isDeepStrictEqual;
function initial(p){
 if(!exact(p,['observations','validationStart']))deny('LEARNING_INVALID_SEED');
 evaluateHypotheses(p);
 return {observations:[...p.observations],validationStart:p.validationStart};
}
function parsed(s){try{return JSON.parse(s);}catch{deny('LEARNING_INTEGRITY');}}
function forecast(problem){
 const r=evaluateHypotheses(problem);
 return {problemHash:r.problemHash,baseline:r.baselineNextPrediction,candidate:r.candidateNextPrediction,rule:r.candidateNextPrediction===null?null:r.selectedCandidate,disposition:r.disposition};
}
function commitment(manifest,reviewHash,committedAt){
 const body={schema:'eternyx-learning-commit-v1',reviewHash,forecast:manifest.forecast,committedAt};
 return {...body,commitmentHash:hash(body)};
}
function outcome(c,actual,observedAt){
 const body={schema:'eternyx-learning-outcome-v1',commitmentHash:c.commitmentHash,actual,observedAt,baselineError:Math.abs(c.forecast.baseline-actual),candidateError:c.forecast.candidate===null?null:Math.abs(c.forecast.candidate-actual),externalActions:false};
 return {...body,outcomeHash:hash(body)};
}
// Private, single-series, trusted local database. No external outcomes or
// automated promotion. A committed forecast cannot be cancelled or replaced.
export function openLearningHistory(path,{mode='locked',scope,seed,clock=Date.now}={}){
 if(mode!=='offline-review')deny('LEARNING_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('LEARNING_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},origin=initial(seed);
 try{if(!lstatSync(path).isFile())deny('LEARNING_INVALID_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function tx(fn){if(closed)deny('LEARNING_CLOSED');db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&v===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('LEARNING_FOREIGN_DB');
    db.exec("CREATE TABLE learning_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,seed TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE learning_runs(seq INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,event_id TEXT NOT NULL UNIQUE,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,created_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','expired','cancelled','committed','observed')),commitment TEXT,outcome TEXT) STRICT; PRAGMA application_id=1163152742; PRAGMA user_version=1;");
    db.prepare('INSERT INTO learning_meta VALUES(1,?,?,0)').run(JSON.stringify(owner),JSON.stringify(origin));
   }else if(app!==APP||v!==1)deny('LEARNING_FOREIGN_DB');
   const m=db.prepare('SELECT * FROM learning_meta WHERE id=1').get();
   if(!m||!same(parsed(m.scope),owner))deny('LEARNING_SCOPE_DENIED');
   if(!same(parsed(m.seed),origin))deny('LEARNING_SEED_CONFLICT');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('LEARNING_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),m=db.prepare('SELECT last_ms FROM learning_meta WHERE id=1').get();
  if(!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||!m||t<m.last_ms)deny('LEARNING_INVALID_CLOCK');
  db.prepare('UPDATE learning_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function refresh(t){db.prepare("UPDATE learning_runs SET state='expired' WHERE state='awaiting_review' AND created_at+?<=?").run(TTL,t);}
 function manifestFor(eventId,seq,problem,previous){
  return {schema:'eternyx-learning-review-v1',scope:owner,eventId,sequence:seq,observationIndex:problem.observations.length,previousOutcomeHash:previous,forecast:forecast(problem),externalActions:false};
 }
 function history(t){
  const rows=db.prepare('SELECT * FROM learning_runs ORDER BY seq LIMIT 65').all();
  if(rows.length>MAX)deny('LEARNING_INTEGRITY');
  const problem=structuredClone(origin),records=[];let previous=null,active=false,lastTime=0;
  for(const r of rows){
   if(active||r.seq!==records.length+1||!label(r.event_id)||typeof r.id!=='string'||!/^[a-f0-9-]{36}$/.test(r.id)||!int(r.created_at,lastTime,t)||problem.observations.length>=128)deny('LEARNING_INTEGRITY');
   const manifest=manifestFor(r.event_id,r.seq,problem,previous);
   if(!same(parsed(r.manifest),manifest)||r.review_hash!==hash(manifest))deny('LEARNING_INTEGRITY');
   const c=r.commitment===null?null:parsed(r.commitment),o=r.outcome===null?null:parsed(r.outcome);
   const committed=r.state==='committed'||r.state==='observed';
   if(committed!==(c!==null)||(r.state==='observed')!==(o!==null))deny('LEARNING_INTEGRITY');
   if(r.state==='expired'&&t<r.created_at+TTL)deny('LEARNING_INTEGRITY');
   if(r.state==='awaiting_review'&&t>=r.created_at+TTL)deny('LEARNING_INTEGRITY');
   lastTime=r.created_at;
   if(c){
    if(!int(c.committedAt,r.created_at,Math.min(t,r.created_at+TTL-1))||!same(c,commitment(manifest,r.review_hash,c.committedAt)))deny('LEARNING_INTEGRITY');
    lastTime=c.committedAt;
   }
   if(o){
    if(!int(o.actual,-1000000,1000000)||!int(o.observedAt,c.committedAt,t)||!same(o,outcome(c,o.actual,o.observedAt)))deny('LEARNING_INTEGRITY');
    problem.observations.push(o.actual);previous=o.outcomeHash;lastTime=o.observedAt;
   }
   active=r.state==='committed'||r.state==='awaiting_review';
   records.push({id:r.id,manifest,reviewHash:r.review_hash,createdAt:r.created_at,expiresAt:r.created_at+TTL,state:r.state,commitment:c,outcome:o});
  }
  return {records,problem,previous,active};
 }
 function operation(fn){
  const result=tx(()=>{const t=now();refresh(t);return fn(history(t),t);});
  if(result?.denial)deny(result.denial);return result;
 }
 function find(h,id){return h.records.find(r=>r.id===id);}
 function prepare(eventId){
  if(!label(eventId))deny('LEARNING_INVALID_EVENT');
  return operation((h,t)=>{
   const old=h.records.find(r=>r.manifest.eventId===eventId);if(old)return old;
   if(h.active)return {denial:'LEARNING_ACTIVE_FORECAST'};
   if(h.records.length>=MAX||h.problem.observations.length>=128)return {denial:'LEARNING_CAPACITY'};
   const seq=h.records.length+1,m=manifestFor(eventId,seq,h.problem,h.previous),id=randomUUID();
   db.prepare("INSERT INTO learning_runs VALUES(?,?,?,?,?,?,'awaiting_review',NULL,NULL)").run(seq,id,eventId,JSON.stringify(m),hash(m),t);
   return find(history(t),id);
  });
 }
 function commit(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('LEARNING_INVALID_APPROVAL');
  return operation((h,t)=>{
   const r=find(h,req.id);if(!r||r.state!=='awaiting_review')return {denial:'LEARNING_INACTIVE'};
   if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {denial:'LEARNING_APPROVAL_REQUIRED'};
   const c=commitment(r.manifest,r.reviewHash,t);
   db.prepare("UPDATE learning_runs SET state='committed',commitment=? WHERE id=?").run(JSON.stringify(c),r.id);
   return find(history(t),r.id);
  });
 }
 function observe(req){
  if(!exact(req,['id','commitmentHash','actual'])||!int(req.actual,-1000000,1000000))deny('LEARNING_INVALID_OUTCOME');
  return operation((h,t)=>{
   const r=find(h,req.id);
   if(!r||!r.commitment||req.commitmentHash!==r.commitment.commitmentHash)return {denial:'LEARNING_COMMITMENT_REQUIRED'};
   if(r.state==='observed')return r.outcome.actual===req.actual?r:{denial:'LEARNING_OUTCOME_CONFLICT'};
   if(r.state!=='committed')return {denial:'LEARNING_INACTIVE'};
   db.prepare("UPDATE learning_runs SET state='observed',outcome=? WHERE id=?").run(JSON.stringify(outcome(r.commitment,req.actual,t)),r.id);
   return find(history(t),r.id);
  });
 }
 function cancel(id){return operation((h,t)=>{
  const r=find(h,id);if(!r||r.state!=='awaiting_review')return {denial:'LEARNING_INACTIVE'};
  db.prepare("UPDATE learning_runs SET state='cancelled' WHERE id=?").run(id);return find(history(t),id);
 });}
 function inspect(id){return operation(h=>find(h,id)??{denial:'LEARNING_UNKNOWN_RUN'});}
 function list(){return operation(h=>h.records);}
 function summary(){return operation(h=>{
  const observed=h.records.filter(r=>r.outcome!==null),paired=observed.filter(r=>r.outcome.candidateError!==null);
  const body={schema:'eternyx-learning-summary-v1',observed:observed.length,paired:paired.length,abstentions:observed.length-paired.length,baselineErrorAll:observed.reduce((n,r)=>n+r.outcome.baselineError,0),baselineErrorPaired:paired.reduce((n,r)=>n+r.outcome.baselineError,0),candidateErrorPaired:paired.reduce((n,r)=>n+r.outcome.candidateError,0),candidateWins:paired.filter(r=>r.outcome.candidateError<r.outcome.baselineError).length,candidateLosses:paired.filter(r=>r.outcome.candidateError>r.outcome.baselineError).length,lastOutcomeHash:h.previous,active:h.active,promoted:false,externalActions:false};
  return {...body,summaryHash:hash(body)};
 });}
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({prepare,commit,observe,cancel,inspect,list,summary,close,promote(){deny('LEARNING_PROMOTION_LOCKED');}});
}
