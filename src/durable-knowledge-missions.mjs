import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from './knowledge-mission.mjs';
import {createAdaptiveMissionController,verifyAdaptiveMissionResult} from './adaptive-mission.mjs';
import {createCognitiveMissionBridge,verifyCognitiveMissionResult} from './cognitive-mission-bridge.mjs';
import {createSpecialistPortfolio,verifySpecialistPortfolioResult} from './specialist-portfolio.mjs';
import {backoffMs,classifyFailure,defaultRetryPolicy,validateRetryPolicy} from './retry-policy.mjs';
const TTL=300000,MAX=16,LEASE=60000;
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
export const COGNITIVE_MISSION_RETENTION_CONSENT='RETAIN_REVIEWED_MISSION_INPUTS_LOCALLY';
export function openDurableCognitiveMissions(path,options){return openDurableMissions(path,options,false,true);}
export function verifyDurableCognitiveResult(manifest,result){
 try{
  if(manifest.schema!=='eternyx-durable-cognitive-mission-v1'||!same(manifest.scope,manifest.mission.scope)||manifest.eventId!==manifest.mission.eventId||!verifyCognitiveMissionResult(manifest.mission,result.missionResult))return false;
  const body={schema:'eternyx-durable-cognitive-mission-result-v1',reviewHash:hash(manifest),missionResult:result.missionResult,externalActions:false};
  return same({...body,resultHash:hash(body)},result);
 }catch{return false;}
}
export const SPECIALIST_RETENTION_CONSENT='RETAIN_REVIEWED_SPECIALIST_INPUTS_LOCALLY';
export function openDurableSpecialistMissions(path,options){return openDurableMissions(path,options,false,false,true);}
export function verifyDurableSpecialistResult(manifest,result){
 try{
  if(manifest.schema!=='eternyx-durable-specialist-v1'||!same(manifest.scope,manifest.mission.scope)||manifest.eventId!==manifest.mission.eventId||!verifySpecialistPortfolioResult(manifest.mission,result.missionResult))return false;
  const body={schema:'eternyx-durable-specialist-result-v1',reviewHash:hash(manifest),missionResult:result.missionResult,externalActions:false};
  return same({...body,resultHash:hash(body)},result);
 }catch{return false;}
}
export function verifyDurableAdaptiveResult(manifest,result){
 try{
  if(manifest.schema!=='eternyx-durable-adaptive-v1'||!verifyAdaptiveMissionResult(manifest.mission,result.missionResult))return false;
  const body={schema:'eternyx-durable-adaptive-result-v1',reviewHash:hash(manifest),missionResult:result.missionResult,externalActions:false};
  return same({...body,resultHash:hash(body)},result);
 }catch{return false;}
}
function openDurableMissions(path,{mode='locked',memoryStore,cognitiveMemory,scope,clock=Date.now,random=Math.random,policy}={},adaptive,cognitive=false,specialist=false){
  const APP=specialist?0x45545350:cognitive?0x4554434d:adaptive?1163152219:1163152205;
  const retryPolicy=validateRetryPolicy(policy===undefined?defaultRetryPolicy():policy);
 const createController=specialist?createSpecialistPortfolio:cognitive?createCognitiveMissionBridge:adaptive?createAdaptiveMissionController:createKnowledgeMissionController;
 const verifyResult=specialist?verifySpecialistPortfolioResult:cognitive?verifyCognitiveMissionResult:adaptive?verifyAdaptiveMissionResult:verifyKnowledgeMissionResult;
 const reviewSchema=specialist?'eternyx-durable-specialist-v1':cognitive?'eternyx-durable-cognitive-mission-v1':adaptive?'eternyx-durable-adaptive-v1':'eternyx-durable-knowledge-v1';
 const resultSchema=specialist?'eternyx-durable-specialist-result-v1':cognitive?'eternyx-durable-cognitive-mission-result-v1':adaptive?'eternyx-durable-adaptive-result-v1':'eternyx-durable-knowledge-result-v1';
 if(mode!=='offline-review')deny('DURABLE_KNOWLEDGE_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function'||typeof random!=='function')deny('DURABLE_KNOWLEDGE_CONFIG');
 if(cognitive&&(!cognitiveMemory||typeof cognitiveMemory.inspect!=='function'||typeof cognitiveMemory.verifyReceipt!=='function'))deny('DURABLE_COGNITIVE_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant};
 function childInput(input){
  if(specialist){
   if(!exact(input,['eventId','objective','candidates','policy','conflicts','consent','retentionConsent'])||input.retentionConsent!==SPECIALIST_RETENTION_CONSENT)deny('DURABLE_SPECIALIST_RETENTION_CONSENT_REQUIRED');
   const {retentionConsent,...request}=input;return request;
  }
  if(!cognitive)return input;
  if(!exact(input,['eventId','decisionEventId','objective','mappings','consent','retentionConsent'])||input.retentionConsent!==COGNITIVE_MISSION_RETENTION_CONSENT)deny('DURABLE_COGNITIVE_RETENTION_CONSENT_REQUIRED');
  const {retentionConsent,...request}=input;return request;
 }
 try{if(!lstatSync(path).isFile())deny('DURABLE_KNOWLEDGE_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
  const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  let closed=false,active=null;
  // Claims taken but not yet run, so the scheduler can claim and dispatch in
  // separate steps without losing the claim's identity.
  const pending=new Map();
 function tx(fn){if(closed)deny('DURABLE_KNOWLEDGE_CLOSED');db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
    if(app===0&&v===0){
     if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('DURABLE_KNOWLEDGE_FOREIGN_DB');
     db.exec("CREATE TABLE mission_meta(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE mission_runs(event_id TEXT PRIMARY KEY,request TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','running','completed','failed','invalidated','cancelled','expired','interrupted')),claim_id TEXT,owner_pid INTEGER,result TEXT) STRICT; PRAGMA user_version=1;");db.exec('PRAGMA application_id='+APP);
     db.prepare('INSERT INTO mission_meta VALUES(1,?,0)').run(JSON.stringify(owner));
    }else if(app!==APP||![1,2].includes(v))deny('DURABLE_KNOWLEDGE_FOREIGN_DB');
    if(v<2){
     // Schema 2 adds a durable approval record, claim fencing, attempt
     // accounting and a dead-letter ledger. An approval is now a persisted
     // fact rather than a string the caller may supply again later, so the
     // scheduler can drive an approved mission without re-authorising it.
     const columns=db.prepare('PRAGMA table_info(mission_runs)').all().map(c=>c.name);
     if(!columns.includes('lease_until'))db.exec('ALTER TABLE mission_runs ADD COLUMN lease_until INTEGER;');
     if(!columns.includes('fence'))db.exec('ALTER TABLE mission_runs ADD COLUMN fence INTEGER NOT NULL DEFAULT 0;');
     if(!columns.includes('attempts'))db.exec('ALTER TABLE mission_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;');
     if(!columns.includes('next_attempt_at'))db.exec('ALTER TABLE mission_runs ADD COLUMN next_attempt_at INTEGER;');
     if(!columns.includes('last_error'))db.exec('ALTER TABLE mission_runs ADD COLUMN last_error TEXT;');
     if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mission_approvals'").get().n===0)
      db.exec("CREATE TABLE mission_approvals(event_id TEXT PRIMARY KEY REFERENCES mission_runs(event_id),review_hash TEXT NOT NULL,approved_at INTEGER NOT NULL) STRICT; CREATE TABLE mission_dead_letters(event_id TEXT PRIMARY KEY REFERENCES mission_runs(event_id),error TEXT NOT NULL,attempts INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT; CREATE INDEX mission_dead_letter_created ON mission_dead_letters(created_at);");
     // Preserve legacy claims as in-flight, not newly approved or retryable.
     const running=db.prepare("SELECT 1 FROM mission_runs WHERE state='running'").get();
     if(running){
      const t=clock(),last=db.prepare('SELECT last_ms FROM mission_meta WHERE id=1').get()?.last_ms;
      if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('INVALID_CLOCK');
      db.prepare("UPDATE mission_runs SET lease_until=?,fence=1,attempts=1 WHERE state='running'").run(t+LEASE);
     }
     db.exec('PRAGMA user_version=2;');
    }
   if(!same(parse(db.prepare('SELECT scope FROM mission_meta WHERE id=1').get()?.scope),owner))deny('DURABLE_KNOWLEDGE_SCOPE');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('DURABLE_KNOWLEDGE_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){const t=clock(),m=db.prepare('SELECT last_ms FROM mission_meta WHERE id=1').get();if(!m||!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<m.last_ms)deny('INVALID_CLOCK');db.prepare('UPDATE mission_meta SET last_ms=? WHERE id=1').run(t);return t;}
 function compile(input){
  const child=createController({mode:'offline-review',memoryStore,cognitiveMemory,scope:owner,clock:()=>0});
  try{const p=child.prepare(childInput(input));if(p.state!=='awaiting_review')deny('DURABLE_ADAPTIVE_NOT_EXECUTABLE');return p.manifest;}finally{child.close();}
 }
 function receipt(m,result){
  const body={schema:resultSchema,reviewHash:hash(m),missionResult:result,externalActions:false};
  return {...body,resultHash:hash(body)};
 }
  function checked(){
   const rows=db.prepare('SELECT r.*,a.review_hash AS approved_hash,a.approved_at FROM mission_runs r LEFT JOIN mission_approvals a ON a.event_id=r.event_id ORDER BY r.rowid LIMIT 17').all();
   if(rows.length>MAX)deny('DURABLE_KNOWLEDGE_INTEGRITY');
   let running=0;
   return rows.map(r=>{
    const input=parse(r.request),m=parse(r.manifest),result=r.result===null?null:parse(r.result);
    if(!exact(m,['schema','scope','eventId','requestHash','createdAt','expiresAt','mission'])||m.schema!==reviewSchema||!same(m.scope,owner)||m.eventId!==r.event_id||input.eventId!==r.event_id||m.requestHash!==hash(input)||m.mission?.eventId!==r.event_id||!same(m.mission.scope,owner)||!integer(m.createdAt,0,Number.MAX_SAFE_INTEGER-TTL)||m.expiresAt!==m.createdAt+TTL||hash(m)!==r.review_hash||(r.state==='completed')!==(result!==null))deny('DURABLE_KNOWLEDGE_INTEGRITY');
    if(specialist){
     const request=childInput(input),p=m.mission;
     if(p.schema!=='eternyx-specialist-portfolio-v1'||p.decision?.state!=='selected'||!same(p.policy,request.policy)||!same(p.conflicts,request.conflicts)||p.objective!==request.objective||!Array.isArray(p.candidates)||!Array.isArray(request.candidates)||p.candidates.length!==request.candidates.length||
      !p.candidates.every((c,i)=>{const q=request.candidates[i];return c.id===q.id&&c.cost===q.cost&&c.value===q.value&&c.required===q.required&&same(c.dependsOn,q.dependsOn)&&c.knowledge.goal===q.goal&&same(c.knowledge.refs,q.refs)&&c.knowledge.query===q.query;}))deny('DURABLE_SPECIALIST_LINEAGE');
    }
    if(cognitive){
     const request=childInput(input),decision=m.mission.decision;
     if(m.mission.schema!=='eternyx-cognitive-mission-review-v1'||!decision||decision.eventId!==request.decisionEventId||!Array.isArray(decision.selectedIds)||!Array.isArray(m.mission.mission?.plans)||!same(decision.selectedIds,m.mission.mission.plans.map(p=>p.id))||!Array.isArray(request.mappings)||!same([...decision.selectedIds].sort(),request.mappings.map(x=>x.optionId).sort()))deny('DURABLE_COGNITIVE_LINEAGE');
    }
    // An approval is a durable fact. A run is approved only when the stored
    // approval names the same review hash the run was reviewed under. The
    // approval survives a retry and is consumed by a terminal outcome, so a
    // failed attempt can be re-run without anyone approving it again.
    const approved=r.approved_hash!==null&&r.approved_hash===r.review_hash;
    if(r.approved_hash!==null&&!approved)deny('DURABLE_KNOWLEDGE_APPROVAL_INTEGRITY');
    if(approved&&!['awaiting_review','running','failed'].includes(r.state))deny('DURABLE_KNOWLEDGE_APPROVAL_INTEGRITY');
    // The effective state is what a scheduler sees: an approved run is
    // 'approved' even though its stored row is still 'awaiting_review'.
    const effective=approved&&r.state==='awaiting_review'?'approved':r.state;
    if(r.state==='running'){
     if(++running>1||!integer(r.owner_pid,1,2147483647)||typeof r.claim_id!=='string'||! /^[0-9a-f-]{36}$/.test(r.claim_id)||!integer(r.fence,1,Number.MAX_SAFE_INTEGER)||!integer(r.attempts,1,Number.MAX_SAFE_INTEGER)||!integer(r.lease_until,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_KNOWLEDGE_INTEGRITY');
    }else if(r.owner_pid!==null||r.claim_id!==null||r.lease_until!==null)deny('DURABLE_KNOWLEDGE_INTEGRITY');
    if(!integer(r.fence,0,Number.MAX_SAFE_INTEGER)||!integer(r.attempts,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_KNOWLEDGE_INTEGRITY');
    if(r.next_attempt_at!==null&&!integer(r.next_attempt_at,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_KNOWLEDGE_INTEGRITY');
    if(result&&(!verifyResult(m.mission,result.missionResult)||!same(receipt(m,result.missionResult),result)))deny('DURABLE_KNOWLEDGE_RESULT');
    return {eventId:r.event_id,input,manifest:m,reviewHash:r.review_hash,state:effective,approved,approvedAt:r.approved_at,claimId:r.claim_id,ownerPid:r.owner_pid,result,fence:r.fence,attempts:r.attempts,leaseUntil:r.lease_until,nextAttemptAt:r.next_attempt_at,lastError:r.last_error};
   });
  }
  function refresh(t){
   const rows=checked();
   for(const r of rows)if(['awaiting_review','approved'].includes(r.state)&&t>=r.manifest.expiresAt){
    db.prepare('DELETE FROM mission_approvals WHERE event_id=?').run(r.eventId);
    db.prepare("UPDATE mission_runs SET state='expired' WHERE event_id=?").run(r.eventId);r.state='expired';
   }
   return rows;
  }
  // The operator record is consumed by strict receipt verifiers. Scheduler
  // bookkeeping is available through the approval, lease and dead-letter APIs.
  const publicView=({eventId,manifest,reviewHash,state,result})=>structuredClone({eventId,manifest,reviewHash,state,result});
  function outcome(fn){const r=tx(fn);if(r.error)deny(r.error);return r.record;}
  // Record an approval durably. The approval is bound to the review hash, so
  // it can only ever authorise exactly the manifest that was reviewed.
  function approve(req){
   if(!exact(req,['eventId','reviewHash','confirmation'])||!label(req.eventId,24))deny('DURABLE_KNOWLEDGE_APPROVAL');
   return outcome(()=>{
    const t=now(),rows=refresh(t),r=rows.find(x=>x.eventId===req.eventId);
    if(!r||r.state!=='awaiting_review')return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
    if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {error:'DURABLE_KNOWLEDGE_APPROVAL'};
    db.prepare('INSERT OR REPLACE INTO mission_approvals(event_id,review_hash,approved_at) VALUES(?,?,?)').run(r.eventId,r.reviewHash,t);
    return {record:publicView(checked().find(x=>x.eventId===r.eventId))};
   });
  }
  // Approved work that has not run yet, in the queue's own order.
  function approved(){
   return tx(()=>refresh(now()).filter(r=>r.approved&&r.state==='approved').map(r=>({eventId:r.eventId,reviewHash:r.reviewHash,approvedAt:r.approvedAt,nextAttemptAt:r.nextAttemptAt})));
  }
 function prepare(input,expectedMissionHash=null){
  if(expectedMissionHash!==null&&(!(cognitive||specialist)||typeof expectedMissionHash!=='string'||! /^[a-f0-9]{64}$/.test(expectedMissionHash)))deny((specialist?'DURABLE_SPECIALIST_PREVIEW_INVALID':'DURABLE_COGNITIVE_PREVIEW_INVALID'));
  const copy=structuredClone(input),serialized=encode(copy,65536);
  return outcome(()=>{
   const t=now(),rows=refresh(t),existing=rows.find(r=>r.eventId===copy?.eventId);
   if(existing){
    if(expectedMissionHash!==null&&hash(existing.manifest.mission)!==expectedMissionHash)return {error:(specialist?'DURABLE_SPECIALIST_PREVIEW_CHANGED':'DURABLE_COGNITIVE_PREVIEW_CHANGED')};
    return same(existing.input,copy)?{record:publicView(existing)}:{error:'DURABLE_KNOWLEDGE_EVENT_CONFLICT'};
   }
   if(rows.length>=MAX)return {error:'DURABLE_KNOWLEDGE_CAPACITY'};
   const mission=compile(copy);
   if(expectedMissionHash!==null&&hash(mission)!==expectedMissionHash)return {error:(specialist?'DURABLE_SPECIALIST_PREVIEW_CHANGED':'DURABLE_COGNITIVE_PREVIEW_CHANGED')};
   const manifest={schema:reviewSchema,scope:owner,eventId:copy.eventId,requestHash:hash(copy),createdAt:t,expiresAt:t+TTL,mission};
    db.prepare("INSERT INTO mission_runs(event_id,request,manifest,review_hash,state,claim_id,owner_pid,result) VALUES(?,?,?,?,'awaiting_review',NULL,NULL,NULL)").run(copy.eventId,serialized,encode(manifest,adaptive||cognitive||specialist?262144:131072),hash(manifest));
   return {record:publicView(checked().find(r=>r.eventId===copy.eventId))};
  });
 }
  async function execute(req){
   if(!exact(req,['eventId','reviewHash','confirmation'])||!label(req.eventId,24))deny('DURABLE_KNOWLEDGE_APPROVAL');
   let child=null;
   const claim=outcome(()=>{
    const t=now(),rows=refresh(t),r=rows.find(x=>x.eventId===req.eventId);
    if(!r||!['awaiting_review','approved'].includes(r.state))return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
    if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {error:'DURABLE_KNOWLEDGE_APPROVAL'};
    return claimRun(r,child=createChild());
   });
   if(claim.terminal)return claim.terminal;
   return runClaim(claim,child);
  }
  function createChild(){return createController({mode:'offline-review',memoryStore,cognitiveMemory,scope:owner,clock:()=>clock()});}
  // Claim an approved run under its durable approval. The approval is a fact
  // about the reviewed manifest, so it authorises exactly one execution of it.
  function claimApprovedInternal(eventId){
   if(!label(eventId,24))deny('DURABLE_KNOWLEDGE_APPROVAL');
   let child=null;
   const claim=outcome(()=>{
    const t=now(),rows=refresh(t),r=rows.find(x=>x.eventId===eventId);
    // refresh() exposes the effective approved state, not the stored
    // awaiting_review row. The matching durable approval is still required.
    if(!r||!r.approved||r.state!=='approved'||(r.nextAttemptAt!==null&&t<r.nextAttemptAt))return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
    if(active||rows.some(x=>x.state==='running'))return {error:'DURABLE_KNOWLEDGE_BUSY'};
    child=createChild();
    return claimRun(r,child);
   });
   if(claim.terminal)return {terminal:claim.terminal};
   return {claim,child};
  }
  // Claim a run: the durable row moves to 'running' under a fresh fence, and
  // the approval is consumed with the claim.
  function claimRun(r,child){
   const rows=checked();
   if(active||rows.some(x=>x.state==='running'))return {error:'DURABLE_KNOWLEDGE_BUSY'};
   let p;
   try{
    p=child.prepare(childInput(r.input));
    if(p.state!=='awaiting_review'||!same(p.manifest,r.manifest.mission))throw Error('STALE');
   }catch{
    child?.close();child=null;
    // A stale manifest cannot retain an executable approval.
    db.prepare('DELETE FROM mission_approvals WHERE event_id=?').run(r.eventId);
    db.prepare("UPDATE mission_runs SET state='invalidated' WHERE event_id=?").run(r.eventId);
    return {record:{terminal:publicView(checked().find(x=>x.eventId===r.eventId))}};
   }
   const started=now();
   if(started>=r.manifest.expiresAt){child.close();child=null;refresh(started);return {error:'DURABLE_KNOWLEDGE_INACTIVE'};}
   const id=randomUUID();
   db.prepare("UPDATE mission_runs SET state='running',claim_id=?,owner_pid=?,fence=fence+1,attempts=attempts+1,lease_until=? WHERE event_id=?").run(id,process.pid,started+LEASE,r.eventId);
   db.prepare('DELETE FROM mission_approvals WHERE event_id=?').run(r.eventId);
   return {record:{id,review:p,manifest:r.manifest,eventId:r.eventId}};
  }
  // Run a claimed mission and settle it durably.
  async function runClaim(claim,child){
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
      else if((cognitive||specialist)&&!matchesCurrent(r))state='invalidated';
      else result=receipt(r.manifest,done.result);
      if((cognitive||specialist)&&state==='completed'&&now()>=r.manifest.expiresAt){state='expired';result=null;}
     }
     db.prepare('UPDATE mission_runs SET state=?,claim_id=NULL,owner_pid=NULL,lease_until=NULL,result=? WHERE event_id=?').run(state,result?encode(result,262144):null,r.eventId);
     return publicView(checked().find(x=>x.eventId===r.eventId));
    });
   }finally{try{child.close();}finally{active=null;}}
  }
  // Execute a durably approved mission. This is the path the shared
  // scheduler uses: the approval already exists, so no new one is asked for.
  async function dispatchApproved(eventId){
   const {claim,child,terminal}=claimApprovedInternal(eventId);
   if(terminal)return terminal;
   return runClaim(claim,child);
  }
  // Claim an approved mission without running it, so the scheduler can claim
  // and dispatch in separate steps without losing the claim's identity.
  function claimApproved(eventId){
   const {claim,child,terminal}=claimApprovedInternal(eventId);
   // A pre-dispatch invalidation took no worker claim. The scheduler can
   // release its unused outer slot without treating it as executed work.
   if(terminal)return null;
   pending.set(eventId,{claim,child});
   return {id:claim.id,eventId};
  }
  async function dispatchClaim(claim){
   if(!claim||typeof claim.id!=='string'||typeof claim.eventId!=='string')deny('DURABLE_KNOWLEDGE_CLAIM');
   const held=pending.get(claim.eventId);
   if(!held||held.claim.id!==claim.id)deny('DURABLE_KNOWLEDGE_CLAIM_LOST');
   pending.delete(claim.eventId);
   return runClaim(held.claim,held.child);
  }
  // Renew the lease of a live claim.
  function renewLease(req){
   if(!exact(req,['eventId','claimId'])||!label(req.eventId,24))deny('DURABLE_KNOWLEDGE_LEASE');
   return outcome(()=>{
    const t=now(),r=refresh(t).find(x=>x.eventId===req.eventId);
    if(!r||r.state!=='running'||r.claimId!==req.claimId)return {error:'DURABLE_KNOWLEDGE_CLAIM_LOST'};
    db.prepare('UPDATE mission_runs SET lease_until=? WHERE event_id=?').run(t+LEASE,r.eventId);
    return {record:{eventId:r.eventId,leaseUntil:t+LEASE,fence:r.fence,attempts:r.attempts}};
   });
  }
  // Record a failed attempt. A retryable failure returns the run to
  // 'approved' with a jittered backoff; a terminal failure dead-letters it.
  function failAttempt(req){
   if(!exact(req,['eventId','claimId','error'])||!label(req.eventId,24)||typeof req.error!=='string'||req.error.length===0||req.error.length>128)deny('DURABLE_KNOWLEDGE_FAILURE');
   return outcome(()=>{
    const t=now(),r=refresh(t).find(x=>x.eventId===req.eventId);
    if(!r||r.state!=='running'||r.claimId!==req.claimId)return {error:'DURABLE_KNOWLEDGE_CLAIM_LOST'};
    const kind=classifyFailure(req.error);
    const retryable=kind==='retryable'&&r.attempts<retryPolicy.maxAttempts;
    if(retryable){
     const delay=backoffMs(r.attempts,retryPolicy,random);
     db.prepare("UPDATE mission_runs SET state='awaiting_review',claim_id=NULL,owner_pid=NULL,lease_until=NULL,next_attempt_at=?,last_error=? WHERE event_id=?").run(t+delay,req.error,r.eventId);
     db.prepare('INSERT OR REPLACE INTO mission_approvals(event_id,review_hash,approved_at) VALUES(?,?,?)').run(r.eventId,r.reviewHash,t);
     return {record:{eventId:r.eventId,state:'approved',retry:true,delayMs:delay,nextAttemptAt:t+delay,error:req.error}};
    }
    const reason=kind==='terminal'?'TERMINAL_FAILURE':'RETRY_BUDGET_EXHAUSTED';
    db.prepare("UPDATE mission_runs SET state='failed',claim_id=NULL,owner_pid=NULL,lease_until=NULL,last_error=? WHERE event_id=?").run(req.error,r.eventId);
    db.prepare('DELETE FROM mission_approvals WHERE event_id=?').run(r.eventId);
    db.prepare('INSERT OR REPLACE INTO mission_dead_letters(event_id,error,attempts,created_at) VALUES(?,?,?,?)').run(r.eventId,reason,r.attempts,t);
    return {record:{eventId:r.eventId,state:'failed',retry:false,reason,error:req.error}};
   });
  }
  function deadLetters(){
   return tx(()=>db.prepare('SELECT event_id,error,attempts,created_at FROM mission_dead_letters ORDER BY created_at,event_id').all());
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
    db.prepare("UPDATE mission_runs SET state='interrupted',claim_id=NULL,owner_pid=NULL,lease_until=NULL WHERE event_id=?").run(r.eventId);
   return {record:publicView(checked().find(x=>x.eventId===r.eventId))};
  });
 }
 function list(){return tx(()=>refresh(now()).map(publicView));}
 function inspect(eventId){return outcome(()=>{const r=refresh(now()).find(x=>x.eventId===eventId);return r?{record:publicView(r)}:{error:'DURABLE_KNOWLEDGE_INACTIVE'};});}
 function matchesCurrent(r){
  try{return same(compile(r.input),r.manifest.mission);}catch{return false;}
 }
 function assess(eventId){
  return outcome(()=>{
   const r=refresh(now()).find(x=>x.eventId===eventId);
   if(!r)return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   const currentEvidence=matchesCurrent(r)?'matches_reviewed_inputs':'stale_or_unavailable';
   return {record:{eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,decisionEventId:r.manifest.mission.decision.eventId,decisionResultHash:r.manifest.mission.decision.resultHash,selectedIds:r.manifest.mission.decision.selectedIds,currentEvidence,historicalVerification:r.state==='completed'?'recomputed_against_retained_manifest':'no_completed_result',resultHash:r.result?.resultHash??null,executionAuthorized:false}};
  });
 }
 function verifyReceipt(eventId,result){
  return outcome(()=>{
   const r=refresh(now()).find(x=>x.eventId===eventId);
   if(!r)return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   return {record:{historical:r.state==='completed'&&same(r.result,result)&&verifyDurableCognitiveResult(r.manifest,result),currentEvidence:matchesCurrent(r)?'matches_reviewed_inputs':'stale_or_unavailable',executionAuthorized:false}};
  });
 }
 function assessSpecialist(eventId){
  return outcome(()=>{
   const r=refresh(now()).find(x=>x.eventId===eventId);
   if(!r)return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   return {record:{eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,allocation:r.manifest.mission.decision.best,currentEvidence:matchesCurrent(r)?'matches_reviewed_inputs':'stale_or_unavailable',historicalVerification:r.state==='completed'?'recomputed_against_retained_manifest':'no_completed_result',resultHash:r.result?.resultHash??null,executionAuthorized:false}};
  });
 }
 function verifySpecialistReceipt(eventId,result){
  return outcome(()=>{
   const r=refresh(now()).find(x=>x.eventId===eventId);
   if(!r)return {error:'DURABLE_KNOWLEDGE_INACTIVE'};
   return {record:{historical:r.state==='completed'&&same(r.result,result)&&verifyDurableSpecialistResult(r.manifest,result),currentEvidence:matchesCurrent(r)?'matches_reviewed_inputs':'stale_or_unavailable',executionAuthorized:false}};
  });
 }
 function close(){if(active)deny('DURABLE_KNOWLEDGE_BUSY');if(!closed){db.close();closed=true;}}
 return Object.freeze({prepare,execute,approve,approved,dispatchApproved,claimApproved,dispatchClaim,renewLease,failAttempt,deadLetters,cancel,recover,list,inspect,close,...(cognitive?{assess,verifyReceipt}:specialist?{assess:assessSpecialist,verifyReceipt:verifySpecialistReceipt}:{})});
}
