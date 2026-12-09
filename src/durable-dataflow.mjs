import {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {createMissionTelemetry, summarizeMissionTelemetry} from './unified-mission-telemetry.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {constants,openSync,closeSync,lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,resolve} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {createNativeDataflow,verifyDataflowResult} from './native-dataflow.mjs';
import {createConditionalMission,verifyConditionalResult} from './conditional-mission.mjs';
import {buildMissionSchedule,validateSchedulePolicy} from './unified-mission-scheduler.mjs';
import {buildAdaptiveSchedule,validateAdaptivePolicy} from './adaptive-queue-scheduling.mjs';
<<<<<<< HEAD
import {backoffMs,classifyFailure,defaultRetryPolicy,validateRetryPolicy} from './retry-policy.mjs';
const TTL=300000,MAX=16,LEASE=60000,HEARTBEAT=20000;
=======
const TTL=300000,MAX=16,LEASE_MS=10000,HEARTBEAT_MS=1000;
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const states=['awaiting_review','running','completed','failed','cancelled','expired','interrupted'];
function encode(v,max){const s=JSON.stringify(v);if(typeof s!=='string'||Buffer.byteLength(s)>max||!equal(v,JSON.parse(s)))deny('DURABLE_DATAFLOW_LIMIT');return s;}
function parse(s,max){if(typeof s!=='string'||Buffer.byteLength(s)>max)deny('DURABLE_DATAFLOW_INTEGRITY');try{return JSON.parse(s);}catch{deny('DURABLE_DATAFLOW_INTEGRITY');}}
function privateFile(path){
 if(typeof process.getuid!=='function'||typeof constants.O_NOFOLLOW!=='number')deny('DURABLE_DATAFLOW_PLATFORM');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0'))deny('DURABLE_DATAFLOW_PATH');
 const p=resolve(path),dir=dirname(p),d=lstatSync(dir);
 if(!d.isDirectory()||d.uid!==process.getuid()||(d.mode&0o077)!==0||realpathSync(dir)!==dir)deny('DURABLE_DATAFLOW_PRIVATE_DIRECTORY');
 try{lstatSync(p);}catch(e){if(e.code!=='ENOENT')throw e;const fd=openSync(p,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);closeSync(fd);}
 const f=lstatSync(p);
 if(!f.isFile()||f.nlink!==1||f.uid!==process.getuid()||(f.mode&0o077)!==0)deny('DURABLE_DATAFLOW_PRIVATE_FILE');
 return p;
}
function absent(pid){try{process.kill(pid,0);return false;}catch(e){if(e.code==='ESRCH')return true;deny('DURABLE_DATAFLOW_OWNER_UNCERTAIN');}}

// Single trusted POSIX host, one scope per private database. No automatic
// retry: a committed running claim survives a crash until explicit recovery.
export function openDurableDataflow(path,options){return openJournal(path,options,false);}
export function openDurableConditionalMissions(path,options){return openJournal(path,options,true);}
export function openUnifiedMissionQueue(path,options){return openJournal(path,options,'unified');}
function openJournal(path,{mode='locked',scope,clock=Date.now,timeoutMs=5000,random=Math.random,policy}={},variant){
  const unified=variant==='unified',conditional=variant===true;
  const retryPolicy=validateRetryPolicy(policy===undefined?defaultRetryPolicy():policy);
 const APP=unified?1163152481:conditional?1163152381:1163152281;
 const reviewSchema=unified?'eternyx-unified-mission-v1':conditional?'eternyx-durable-conditional-v1':'eternyx-durable-dataflow-v1';
 const resultSchema=unified?'eternyx-unified-mission-result-v1':conditional?'eternyx-durable-conditional-result-v1':'eternyx-durable-dataflow-result-v1';
 function kindOf(m){
  const kind=m?.schema==='eternyx-native-dataflow-v1'?'native':m?.schema==='eternyx-conditional-v1'?'conditional':null;
  if(!kind||(!unified&&kind!==(conditional?'conditional':'native')))deny('DURABLE_DATAFLOW_ENGINE_DENIED');
  return kind;
 }
 const engineFor=k=>k==='conditional'?createConditionalMission:createNativeDataflow;
 const verify=(m,v,scope)=>(kindOf(m)==='conditional'?verifyConditionalResult:verifyDataflowResult)(m,v,scope);
 const receipt=(m,v)=>{const b={schema:resultSchema,reviewHash:hash(m),dataflowResult:v,externalActions:false};return {...b,resultHash:hash(b)};};
  if(mode!=='local-rehearsal')deny('DURABLE_DATAFLOW_LOCKED');
  if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||typeof clock!=='function'||!int(timeoutMs,1,30000)||typeof random!=='function')deny('DURABLE_DATAFLOW_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},config=JSON.stringify({scope:owner,timeoutMs});
  const db=new DatabaseSync(privateFile(path),{allowExtension:false,enableDoubleQuotedStringLiterals:false});let closed=false,active=false;
  // Claims taken but not yet run, so the scheduler can claim and dispatch in
  // separate steps without losing the claim's identity.
  const pending=new Map();
 function tx(fn){if(closed)deny('DURABLE_DATAFLOW_CLOSED');db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&v===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('DURABLE_DATAFLOW_FOREIGN_DB');
    db.exec("CREATE TABLE dataflow_meta(id INTEGER PRIMARY KEY CHECK(id=1),config TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE dataflow_runs(event_id TEXT PRIMARY KEY,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','running','completed','failed','cancelled','expired','interrupted')),claim_id TEXT,owner_pid INTEGER,result TEXT) STRICT; PRAGMA user_version=1; PRAGMA application_id="+APP+";");
    db.prepare('INSERT INTO dataflow_meta VALUES(1,?,0)').run(config);
<<<<<<< HEAD
    }else if(app!==APP||!(unified?[1,2,3,4,5]:[1,2,3,5]).includes(v))deny('DURABLE_DATAFLOW_FOREIGN_DB');
=======
   }else if(app!==APP||!(unified?[1,2,3,4,5]:[1,2,3]).includes(v))deny('DURABLE_DATAFLOW_FOREIGN_DB');
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
   if(db.prepare('SELECT config FROM dataflow_meta WHERE id=1').get()?.config!==config)deny('DURABLE_DATAFLOW_SCOPE_OR_CONFIG');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('DURABLE_DATAFLOW_INTEGRITY');
   if(v<2){db.exec("CREATE TABLE dataflow_approvals(event_id TEXT PRIMARY KEY REFERENCES dataflow_runs(event_id),review_hash TEXT NOT NULL,approved_at INTEGER NOT NULL) STRICT; PRAGMA user_version=2;");}
   if(v<3){db.exec("CREATE TABLE dataflow_stop_requests(event_id TEXT PRIMARY KEY REFERENCES dataflow_runs(event_id),claim_id TEXT NOT NULL,review_hash TEXT NOT NULL,requested_at INTEGER NOT NULL) STRICT; PRAGMA user_version=3;");}
<<<<<<< HEAD
    if(unified&&v<4){
     if(db.prepare("SELECT count(*) AS n FROM dataflow_runs WHERE state='running'").get().n)deny('UNIFIED_TELEMETRY_UPGRADE_BUSY');
     db.exec("CREATE TABLE mission_telemetry(event_id TEXT PRIMARY KEY REFERENCES dataflow_runs(event_id),review_hash TEXT NOT NULL,claim_id TEXT NOT NULL,dispatch_mode TEXT NOT NULL,schedule_hash TEXT,approved_at INTEGER,started_at INTEGER NOT NULL,finished_at INTEGER,elapsed_ms INTEGER,outcome TEXT NOT NULL,result_hash TEXT) STRICT; PRAGMA user_version=4;");
    }
    if(v<5){
     // Schema 5 adds claim fencing, attempt accounting, a lease and a
     // dead-letter ledger. Existing rows keep their meaning: they were never
     // retried, so their attempt count starts at zero and they have no dead
     // letter. A legacy running row retains its claim and starts at attempt
     // one with a valid fence and lease; it is not returned to the queue.
     const columns=db.prepare('PRAGMA table_info(dataflow_runs)').all().map(c=>c.name);
     if(!columns.includes('lease_until'))db.exec('ALTER TABLE dataflow_runs ADD COLUMN lease_until INTEGER;');
     if(!columns.includes('fence'))db.exec('ALTER TABLE dataflow_runs ADD COLUMN fence INTEGER NOT NULL DEFAULT 0;');
     if(!columns.includes('attempts'))db.exec('ALTER TABLE dataflow_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;');
     if(!columns.includes('next_attempt_at'))db.exec('ALTER TABLE dataflow_runs ADD COLUMN next_attempt_at INTEGER;');
     if(!columns.includes('last_error'))db.exec('ALTER TABLE dataflow_runs ADD COLUMN last_error TEXT;');
     if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='dataflow_dead_letters'").get().n===0)
      db.exec("CREATE TABLE dataflow_dead_letters(event_id TEXT PRIMARY KEY REFERENCES dataflow_runs(event_id),error TEXT NOT NULL,attempts INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT; CREATE INDEX dataflow_dead_letter_created ON dataflow_dead_letters(created_at);");
     const running=db.prepare("SELECT 1 FROM dataflow_runs WHERE state='running' AND lease_until IS NULL").get();
     if(running){
      const t=clock(),last=db.prepare('SELECT last_ms FROM dataflow_meta WHERE id=1').get()?.last_ms;
      if(!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('INVALID_CLOCK');
      db.prepare("UPDATE dataflow_runs SET lease_until=?,fence=1,attempts=1 WHERE state='running' AND lease_until IS NULL").run(t+LEASE);
     }
     db.exec('PRAGMA user_version=5;');
    }
=======
   if(unified&&v<4){
    if(db.prepare("SELECT count(*) AS n FROM dataflow_runs WHERE state='running'").get().n)deny('UNIFIED_TELEMETRY_UPGRADE_BUSY');
    db.exec("CREATE TABLE mission_telemetry(event_id TEXT PRIMARY KEY REFERENCES dataflow_runs(event_id),review_hash TEXT NOT NULL,claim_id TEXT NOT NULL,dispatch_mode TEXT NOT NULL,schedule_hash TEXT,approved_at INTEGER,started_at INTEGER NOT NULL,finished_at INTEGER,elapsed_ms INTEGER,outcome TEXT NOT NULL,result_hash TEXT) STRICT; PRAGMA user_version=4;");
   }
   if(unified&&v<5){
    // Upgrade only quiescent stores. Historical terminal telemetry is not
    // backfilled with invented heartbeat evidence.
    if(db.prepare("SELECT count(*) AS n FROM dataflow_runs WHERE state='running'").get().n)deny('UNIFIED_LEASE_UPGRADE_BUSY');
    db.exec("ALTER TABLE mission_telemetry ADD COLUMN heartbeat_at INTEGER; ALTER TABLE mission_telemetry ADD COLUMN lease_until INTEGER; ALTER TABLE mission_telemetry ADD COLUMN heartbeat_count INTEGER; PRAGMA user_version=5;");
   }
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
   if(db.prepare('PRAGMA foreign_key_check').all().length)deny('DURABLE_DATAFLOW_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),old=db.prepare('SELECT last_ms FROM dataflow_meta WHERE id=1').get()?.last_ms;
  if(!int(old,0,Number.MAX_SAFE_INTEGER-TTL)||!int(t,old,Number.MAX_SAFE_INTEGER-TTL))deny('DURABLE_DATAFLOW_CLOCK');
  db.prepare('UPDATE dataflow_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function compile(input){
  let kind=conditional?'conditional':'native',request=input;
  if(unified){
   if(!exact(input,['eventId','kind','plan'])||!['native','conditional'].includes(input.kind))deny('UNIFIED_MISSION_KIND_DENIED');
   kind=input.kind;request={eventId:input.eventId,plan:input.plan};
  }
  const h=engineFor(kind)({mode,scope:owner,timeoutMs,clock:()=>0});
  try{return h.prepare(owner,request).manifest;}finally{h.close();}
 }
 function checked(t){
  const rows=db.prepare('SELECT r.*,a.review_hash AS approved_hash,a.approved_at,c.claim_id AS stop_claim,c.review_hash AS stop_hash,c.requested_at AS stop_at FROM dataflow_runs r LEFT JOIN dataflow_approvals a ON a.event_id=r.event_id LEFT JOIN dataflow_stop_requests c ON c.event_id=r.event_id ORDER BY r.rowid LIMIT 17').all();if(rows.length>MAX)deny('DURABLE_DATAFLOW_INTEGRITY');
  if(db.prepare('PRAGMA foreign_key_check').all().length)deny('DURABLE_DATAFLOW_INTEGRITY');
  let running=0;
  const records=rows.map(r=>{
   const m=parse(r.manifest,131072),result=r.result===null?null:parse(r.result,262144);
   if(!exact(m,['schema','scope','eventId','createdAt','expiresAt','dataflow'])||m.schema!==reviewSchema||!equal(m.scope,owner)||m.eventId!==r.event_id||!label(m.eventId)||!int(m.createdAt,0,t)||m.expiresAt!==m.createdAt+TTL||hash(m)!==r.review_hash||!states.includes(r.state)||(r.state==='completed')!==(result!==null))deny('DURABLE_DATAFLOW_INTEGRITY');
   if(!equal(m.dataflow,compile({eventId:m.eventId,plan:m.dataflow?.plan,...(unified?{kind:kindOf(m.dataflow)}:{})})))deny('DURABLE_DATAFLOW_INTEGRITY');
    if(r.state==='running'){if(++running>1||!uuid(r.claim_id)||!int(r.owner_pid,1,2147483647)||!int(r.fence,1,Number.MAX_SAFE_INTEGER)||!int(r.attempts,1,Number.MAX_SAFE_INTEGER)||!int(r.lease_until,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_DATAFLOW_INTEGRITY');}
    else if(r.claim_id!==null||r.owner_pid!==null||r.lease_until!==null)deny('DURABLE_DATAFLOW_INTEGRITY');
    if(!int(r.fence,0,Number.MAX_SAFE_INTEGER)||!int(r.attempts,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_DATAFLOW_INTEGRITY');
    if(r.next_attempt_at!==null&&!int(r.next_attempt_at,0,Number.MAX_SAFE_INTEGER))deny('DURABLE_DATAFLOW_INTEGRITY');
   if(result&&(!verify(m.dataflow,result.dataflowResult,owner)||!equal(result,receipt(m,result.dataflowResult))))deny('DURABLE_DATAFLOW_RESULT');
   const queued=r.approved_hash!==null;
   if(queued&&(r.state!=='awaiting_review'||r.approved_hash!==r.review_hash||!int(r.approved_at,m.createdAt,Math.min(t,m.expiresAt-1))))deny('DURABLE_DATAFLOW_APPROVAL_INTEGRITY');
   if(!queued&&r.approved_at!==null)deny('DURABLE_DATAFLOW_APPROVAL_INTEGRITY');
   if(r.stop_claim!==null&&(r.state!=='running'||r.stop_claim!==r.claim_id||r.stop_hash!==r.review_hash||!int(r.stop_at,m.createdAt,t)))deny('DURABLE_DATAFLOW_STOP_INTEGRITY');
   if(r.stop_claim===null&&(r.stop_hash!==null||r.stop_at!==null))deny('DURABLE_DATAFLOW_STOP_INTEGRITY');
    return {eventId:r.event_id,manifest:m,reviewHash:r.review_hash,state:queued?'approved':r.state,approvedAt:r.approved_at,claimId:r.claim_id,ownerPid:r.owner_pid,stopRequestedAt:r.stop_at,result,fence:r.fence,attempts:r.attempts,leaseUntil:r.lease_until,nextAttemptAt:r.next_attempt_at,lastError:r.last_error};
  });
  if(unified){
   createMissionTelemetry(db,records,t);
   checkLeases(records,t);
  }
  return records;
 }
 // Lease expiry is suspicion, never proof that a process has stopped.
 // Existing exclusive claims and explicit dead-owner recovery remain authoritative.
 function checkLeases(rows,t){
  const records=new Map(rows.map(r=>[r.eventId,r]));
  const leases=db.prepare('SELECT event_id,claim_id,started_at,finished_at,heartbeat_at,lease_until,heartbeat_count FROM mission_telemetry ORDER BY rowid LIMIT 17').all();
  for(const l of leases){
   const r=records.get(l.event_id);
   if(!r)deny('UNIFIED_LEASE_INTEGRITY');
   const empty=l.heartbeat_at===null&&l.lease_until===null&&l.heartbeat_count===null;
   if(empty){if(r.state==='running')deny('UNIFIED_LEASE_INTEGRITY');continue;}
   if(!int(l.heartbeat_at,l.started_at,Math.min(t,l.finished_at??t,r.manifest.expiresAt-1))||
      l.lease_until!==Math.min(l.heartbeat_at+LEASE_MS,r.manifest.expiresAt)||
      !int(l.heartbeat_count,0,Math.floor((l.heartbeat_at-l.started_at)/HEARTBEAT_MS))||
      (l.heartbeat_count===0&&l.heartbeat_at!==l.started_at))deny('UNIFIED_LEASE_INTEGRITY');
  }
  return leases;
 }
 function renewLease(r,claim,t){
  const l=db.prepare('SELECT heartbeat_at,lease_until FROM mission_telemetry WHERE event_id=? AND claim_id=? AND outcome=\'running\'').get(r.eventId,claim.id);
  if(!l||t>=l.lease_until)deny('UNIFIED_LEASE_EXPIRED');
  if(t-l.heartbeat_at>=HEARTBEAT_MS){
   if(db.prepare('UPDATE mission_telemetry SET heartbeat_at=?,lease_until=?,heartbeat_count=heartbeat_count+1 WHERE event_id=? AND claim_id=? AND outcome=\'running\' AND lease_until>?').run(t,Math.min(t+LEASE_MS,r.manifest.expiresAt),r.eventId,claim.id,t).changes!==1)deny('UNIFIED_LEASE_CLAIM_LOST');
  }
 }
 function leaseStatus(){
  return tx(()=>{
   const t=now(),rows=refresh(t),leases=checkLeases(rows,t);
   return {schema:'eternyx-unified-lease-status-v1',leaseMs:LEASE_MS,heartbeatMs:HEARTBEAT_MS,automaticRetry:false,automaticTakeover:false,
    claims:leases.map(l=>{
     const r=rows.find(x=>x.eventId===l.event_id);
     return {eventId:r.eventId,state:r.state,heartbeatAt:l.heartbeat_at,leaseUntil:l.lease_until,heartbeatCount:l.heartbeat_count,
      leaseState:l.heartbeat_at===null?'unmeasured':r.state==='running'?(t>=l.lease_until?'stale':'current'):'terminal'};
    })};
  });
 }
 function refresh(t){
  const rows=checked(t);
  for(const r of rows)if(['awaiting_review','approved'].includes(r.state)&&t>=r.manifest.expiresAt){
   db.prepare('DELETE FROM dataflow_approvals WHERE event_id=?').run(r.eventId);
   db.prepare("UPDATE dataflow_runs SET state='expired' WHERE event_id=?").run(r.eventId);r.state='expired';r.approvedAt=null;
  }
  return rows;
 }
  // The public record shape is a governance contract: it names exactly the
  // reviewed manifest, its state and its verified result. Lease and attempt
  // bookkeeping is exposed through summaries() so it cannot widen it.
  const view=({claimId,ownerPid,approvedAt,stopRequestedAt,fence,attempts,leaseUntil,nextAttemptAt,lastError,...r})=>structuredClone({...r,...(approvedAt===null?{}:{approvedAt}),...(stopRequestedAt===null?{}:{stopRequestedAt})});
 function outcome(fn){const r=tx(fn);if(r.error)deny(r.error);return r.record;}
 function prepare(input){
  const candidate=compile(structuredClone(input));
  return outcome(()=>{
   const t=now(),rows=refresh(t),old=rows.find(r=>r.eventId===candidate.eventId);
   if(old)return equal(old.manifest.dataflow,candidate)?{record:view(old)}:{error:'DURABLE_DATAFLOW_EVENT_CONFLICT'};
   if(rows.length>=MAX)return {error:'DURABLE_DATAFLOW_CAPACITY'};
   const m={schema:reviewSchema,scope:owner,eventId:candidate.eventId,createdAt:t,expiresAt:t+TTL,dataflow:candidate};
    db.prepare("INSERT INTO dataflow_runs(event_id,manifest,review_hash,state,claim_id,owner_pid,result) VALUES(?,?,?,'awaiting_review',NULL,NULL,NULL)").run(m.eventId,encode(m,131072),hash(m));
   return {record:view(checked(t).find(r=>r.eventId===m.eventId))};
  });
 }
 function validApproval(q){return exact(q,['eventId','reviewHash','confirmation'])&&label(q.eventId);}
 function matchesApproval(q,r){return q.reviewHash===r.reviewHash&&q.confirmation==='APPROVE '+r.reviewHash;}
 function approve(q){
  if(!validApproval(q))deny('DURABLE_DATAFLOW_APPROVAL');
  return outcome(()=>{
   const t=now(),r=refresh(t).find(x=>x.eventId===q.eventId);
   if(!r||r.state!=='awaiting_review')return {error:'DURABLE_DATAFLOW_INACTIVE'};
   if(!matchesApproval(q,r))return {error:'DURABLE_DATAFLOW_APPROVAL'};
   db.prepare('INSERT INTO dataflow_approvals VALUES(?,?,?)').run(r.eventId,r.reviewHash,t);
   return {record:view(checked(t).find(x=>x.eventId===r.eventId))};
  });
 }
<<<<<<< HEAD
  function claimNext(q,queued,schedule=null){
   return outcome(()=>{
    const t=now(),rows=refresh(t);
    if(!queued){
     const r=rows.find(x=>x.eventId===q.eventId);
     if(!r||r.state!=='awaiting_review')return {error:'DURABLE_DATAFLOW_INACTIVE'};
     if(!matchesApproval(q,r))return {error:'DURABLE_DATAFLOW_APPROVAL'};
    }
    if(active||rows.some(x=>x.state==='running'))return {error:'DURABLE_DATAFLOW_BUSY'};
    // Recompute the reviewed admission decision under the exclusive claim transaction.
    let r;
    if(schedule){
     const current=schedule.adaptive?adaptiveSchedule(rows,t,schedule.policy):buildMissionSchedule(rows,t,schedule.policy,owner);
     if(current.scheduleHash!==schedule.scheduleHash)return {error:'UNIFIED_SCHEDULE_STALE'};
     r=rows.find(x=>x.eventId===current.selectedEventId&&x.state==='approved');
    }else{
     // Stable submission order breaks ties in the approval timestamp.
     r=queued?rows.filter(x=>x.state==='approved'&&(!q||q.eventId===x.eventId)).sort((a,b)=>a.approvedAt-b.approvedAt)[0]:rows.find(x=>x.eventId===q.eventId);
    }
    if(!r)return {record:null};
    const id=randomUUID();
    if(queued)db.prepare('DELETE FROM dataflow_approvals WHERE event_id=?').run(r.eventId);
    db.prepare("UPDATE dataflow_runs SET state='running',claim_id=?,owner_pid=?,lease_until=?,fence=fence+1,attempts=attempts+1,next_attempt_at=NULL WHERE event_id=?").run(id,process.pid,t+LEASE,r.eventId);
    if(unified)db.prepare("INSERT INTO mission_telemetry VALUES(?,?,?,?,?,?,?,NULL,NULL,'running',NULL)").run(r.eventId,r.reviewHash,id,schedule?'reviewed-schedule':queued?'fifo':'direct',schedule?.scheduleHash??null,queued?r.approvedAt:null,t);
    return {record:{id,manifest:r.manifest,started:t,fence:r.fence+1,attempts:r.attempts+1}};
   });
  }
  // Claim one durably approved run without running it. The approval already
  // exists, so no new approval is asked for; only the claim is taken.
  function claimApproved(eventId){
   if(!label(eventId))deny('DURABLE_DATAFLOW_APPROVAL');
   const claim=claimNext({eventId},true);
   if(!claim)return null;
   pending.set(eventId,claim);
   return {id:claim.id,eventId};
  }
  // Run a claim that was taken earlier. Only the holder of that claim may run
  // it, and only until its lease is lost.
  async function dispatchClaim(claim){
   if(!claim||typeof claim.id!=='string'||typeof claim.eventId!=='string')deny('DURABLE_DATAFLOW_CLAIM');
   const held=pending.get(claim.eventId);
   if(!held||held.id!==claim.id)deny('DURABLE_DATAFLOW_CLAIM_LOST');
   pending.delete(claim.eventId);
   return runClaim(held);
  }
  // Execute one durably approved run in a single step.
  async function dispatchApproved(eventId){
   const claim=claimApproved(eventId);
   if(!claim)return null;
   return dispatchClaim(claim);
  }
  // Approved work that has not run yet, in the queue's own order.
  function approved(){
   return tx(()=>refresh(now()).filter(r=>r.state==='approved').map(r=>({eventId:r.eventId,reviewHash:r.reviewHash,approvedAt:r.approvedAt,nextAttemptAt:r.nextAttemptAt})));
  }
  // Renew the lease of a live claim. A healthy long run is not interrupted
  // merely because it outlived one lease period.
  function renewLease(req){
   if(!exact(req,['eventId','claimId'])||!label(req.eventId))deny('DURABLE_DATAFLOW_LEASE');
   return outcome(()=>{
    const t=now(),r=refresh(t).find(x=>x.eventId===req.eventId);
    if(!r||r.state!=='running'||r.claimId!==req.claimId)return {error:'DURABLE_DATAFLOW_CLAIM_LOST'};
    db.prepare('UPDATE dataflow_runs SET lease_until=? WHERE event_id=?').run(t+LEASE,r.eventId);
    return {record:{eventId:r.eventId,leaseUntil:t+LEASE,fence:r.fence,attempts:r.attempts}};
   });
  }
  // Record a failed attempt. A retryable failure returns the run to
  // 'approved' with a jittered backoff; a terminal failure dead-letters it.
  function failAttempt(req){
   if(!exact(req,['eventId','claimId','error'])||!label(req.eventId)||typeof req.error!=='string'||req.error.length===0||req.error.length>128)deny('DURABLE_DATAFLOW_FAILURE');
   return outcome(()=>{
    const t=now(),r=refresh(t).find(x=>x.eventId===req.eventId);
    if(!r||r.state!=='running'||r.claimId!==req.claimId)return {error:'DURABLE_DATAFLOW_CLAIM_LOST'};
    const kind=classifyFailure(req.error);
    const retryable=kind==='retryable'&&r.attempts<retryPolicy.maxAttempts;
    if(retryable){
     const delay=backoffMs(r.attempts,retryPolicy,random);
     db.prepare("UPDATE dataflow_runs SET state='awaiting_review',claim_id=NULL,owner_pid=NULL,lease_until=NULL,next_attempt_at=?,last_error=? WHERE event_id=?").run(t+delay,req.error,r.eventId);
     db.prepare('INSERT OR REPLACE INTO dataflow_approvals(event_id,review_hash,approved_at) VALUES(?,?,?)').run(r.eventId,r.reviewHash,t);
     return {record:{eventId:r.eventId,state:'approved',retry:true,delayMs:delay,nextAttemptAt:t+delay,error:req.error}};
    }
    const reason=kind==='terminal'?'TERMINAL_FAILURE':'RETRY_BUDGET_EXHAUSTED';
    db.prepare("UPDATE dataflow_runs SET state='failed',claim_id=NULL,owner_pid=NULL,lease_until=NULL,last_error=? WHERE event_id=?").run(req.error,r.eventId);
    db.prepare('DELETE FROM dataflow_approvals WHERE event_id=?').run(r.eventId);
    db.prepare('INSERT OR REPLACE INTO dataflow_dead_letters(event_id,error,attempts,created_at) VALUES(?,?,?,?)').run(r.eventId,reason,r.attempts,t);
    return {record:{eventId:r.eventId,state:'failed',retry:false,reason,error:req.error}};
   });
  }
  function deadLetters(){
   return tx(()=>db.prepare('SELECT event_id,error,attempts,created_at FROM dataflow_dead_letters ORDER BY created_at,event_id').all());
  }
=======
 function claimNext(q,queued,schedule=null){
  return outcome(()=>{
   const t=now(),rows=refresh(t);
   if(!queued){
    const r=rows.find(x=>x.eventId===q.eventId);
    if(!r||r.state!=='awaiting_review')return {error:'DURABLE_DATAFLOW_INACTIVE'};
    if(!matchesApproval(q,r))return {error:'DURABLE_DATAFLOW_APPROVAL'};
   }
   if(active||rows.some(x=>x.state==='running'))return {error:'DURABLE_DATAFLOW_BUSY'};
   // Recompute the reviewed admission decision under the exclusive claim transaction.
   let r;
   if(schedule){
    const current=schedule.adaptive?adaptiveSchedule(rows,t,schedule.policy):buildMissionSchedule(rows,t,schedule.policy,owner);
    if(current.scheduleHash!==schedule.scheduleHash)return {error:'UNIFIED_SCHEDULE_STALE'};
    r=rows.find(x=>x.eventId===current.selectedEventId&&x.state==='approved');
   }else{
    // Stable submission order breaks ties in the approval timestamp.
    r=queued?rows.filter(x=>x.state==='approved').sort((a,b)=>a.approvedAt-b.approvedAt)[0]:rows.find(x=>x.eventId===q.eventId);
   }
   if(!r)return {record:null};
   const id=randomUUID();
   if(queued)db.prepare('DELETE FROM dataflow_approvals WHERE event_id=?').run(r.eventId);
   db.prepare("UPDATE dataflow_runs SET state='running',claim_id=?,owner_pid=? WHERE event_id=?").run(id,process.pid,r.eventId);
   if(unified)db.prepare("INSERT INTO mission_telemetry(event_id,review_hash,claim_id,dispatch_mode,schedule_hash,approved_at,started_at,finished_at,elapsed_ms,outcome,result_hash,heartbeat_at,lease_until,heartbeat_count) VALUES(?,?,?,?,?,?,?,NULL,NULL,'running',NULL,?,?,0)").run(r.eventId,r.reviewHash,id,schedule?'reviewed-schedule':queued?'fifo':'direct',schedule?.scheduleHash??null,queued?r.approvedAt:null,t,t,Math.min(t+LEASE_MS,r.manifest.expiresAt));
   return {record:{id,manifest:r.manifest,started:t}};
  });
 }
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
 async function execute(q){
  if(!validApproval(q))deny('DURABLE_DATAFLOW_APPROVAL');
  return runClaim(claimNext(q,false));
 }
 async function dispatchNext(confirmation){
  if(confirmation!=='DISPATCH_NEXT_APPROVED')deny('DURABLE_DATAFLOW_DISPATCH_APPROVAL');
  const claim=claimNext(null,true);
  return claim?runClaim(claim):null;
 }
 function previewSchedule(policy){
  const safe=validateSchedulePolicy(policy);
  return tx(()=>{const t=now();return buildMissionSchedule(refresh(t),t,safe,owner);});
 }
 async function dispatchScheduled(q){
  if(!exact(q,['policy','scheduleHash','confirmation'])||typeof q.scheduleHash!=='string'||! /^[a-f0-9]{64}$/.test(q.scheduleHash)||q.confirmation!=='DISPATCH '+q.scheduleHash)deny('UNIFIED_SCHEDULE_APPROVAL');
  const policy=validateSchedulePolicy(q.policy),claim=claimNext(null,true,{policy,scheduleHash:q.scheduleHash});
  return claim?runClaim(claim):null;
 }
 function adaptiveSchedule(rows,t,policy){
  return buildAdaptiveSchedule(rows,t,policy,owner,createMissionTelemetry(db,rows,t));
 }
 function previewAdaptiveSchedule(policy){
  const safe=validateAdaptivePolicy(policy);
  return tx(()=>{const t=now();return adaptiveSchedule(refresh(t),t,safe);});
 }
 async function dispatchAdaptive(q){
  if(!exact(q,['policy','scheduleHash','confirmation'])||typeof q.scheduleHash!=='string'||!/^[a-f0-9]{64}$/.test(q.scheduleHash)||q.confirmation!=='DISPATCH ADAPTIVE '+q.scheduleHash)deny('UNIFIED_ADAPTIVE_APPROVAL');
  const policy=validateAdaptivePolicy(q.policy),claim=claimNext(null,true,{policy,scheduleHash:q.scheduleHash,adaptive:true});
  return claim?runClaim(claim):null;
 }
 async function runClaim(claim){
  const eventId=claim.manifest.eventId;
  active=true;const monotonicStart=performance.now();let child,done,timer,supervisionFailed=false;
  try{
   let observed=claim.started;
   const deadlineClock=()=>{const t=clock();if(!int(t,observed,claim.manifest.expiresAt-1))deny('DURABLE_DATAFLOW_DEADLINE');observed=t;return t;};
   try{
    child=engineFor(kindOf(claim.manifest.dataflow))({mode,scope:owner,timeoutMs,clock:deadlineClock});
    const p=child.prepare(owner,{eventId,plan:claim.manifest.dataflow.plan});
    if(!equal(p.manifest,claim.manifest.dataflow))deny('DURABLE_DATAFLOW_REVIEW_MISMATCH');
    const pending=child.execute(owner,{id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
<<<<<<< HEAD
     // The claim remains exclusive while cancellation drains actual workers.
     // The lease is renewed on the same tick, so a healthy long run is not
     // interrupted merely because it outlived one lease period.
     let lastRenew=claim.started;
     timer=setInterval(()=>{
      try{
       const r=tx(()=>checked(now()).find(x=>x.eventId===eventId));
       if(!r||r.state!=='running'||r.claimId!==claim.id||r.ownerPid!==process.pid)deny('DURABLE_DATAFLOW_CLAIM_LOST');
       if(r.stopRequestedAt!==null)child.cancel(owner,p.id);
       else if(clock()-lastRenew>=HEARTBEAT){tx(()=>{db.prepare('UPDATE dataflow_runs SET lease_until=? WHERE event_id=? AND claim_id=?').run(clock()+LEASE,eventId,claim.id);});lastRenew=clock();}
      }catch{supervisionFailed=true;try{child.cancel(owner,p.id);}catch{}}
     },25);timer.unref();
=======
    // The claim remains exclusive while cancellation drains actual workers.
    timer=setInterval(()=>{
     try{
      const r=tx(()=>{
       const t=now(),row=checked(t).find(x=>x.eventId===eventId);
       if(!row||row.state!=='running'||row.claimId!==claim.id||row.ownerPid!==process.pid)deny('DURABLE_DATAFLOW_CLAIM_LOST');
       if(unified)renewLease(row,claim,t);
       return row;
      });
      if(r.stopRequestedAt!==null)child.cancel(owner,p.id);
     }catch{supervisionFailed=true;try{child.cancel(owner,p.id);}catch{}}
    },25);timer.unref();
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
    try{done=await pending;}finally{clearInterval(timer);}
   }catch{done={state:'failed',result:null};}
   return tx(()=>{
    const t=now(),r=checked(t).find(x=>x.eventId===eventId);
    if(!r||r.state!=='running'||r.claimId!==claim.id||r.ownerPid!==process.pid)deny('DURABLE_DATAFLOW_CLAIM_LOST');
    let state='failed',result=null;
    // Even a verified worker result cannot publish success after lease expiry.
    const leaseCurrent=!unified||t<db.prepare('SELECT lease_until FROM mission_telemetry WHERE event_id=? AND claim_id=?').get(eventId,claim.id)?.lease_until;
    if(r.stopRequestedAt!==null)state='cancelled';
    else if(t>=r.manifest.expiresAt)state='expired';
    else if(leaseCurrent&&!supervisionFailed&&done.state==='completed'&&verify(r.manifest.dataflow,done.result,owner)){state='completed';result=receipt(r.manifest,done.result);}
    if(unified){
     const elapsed=Math.max(0,Math.ceil(performance.now()-monotonicStart));
     if(db.prepare('UPDATE mission_telemetry SET finished_at=?,elapsed_ms=?,outcome=?,result_hash=? WHERE event_id=? AND claim_id=? AND outcome=\'running\'').run(t,elapsed,state,result?.resultHash??null,r.eventId,claim.id).changes!==1)deny('UNIFIED_TELEMETRY_CLAIM_LOST');
    }
     db.prepare('DELETE FROM dataflow_stop_requests WHERE event_id=?').run(r.eventId);
     db.prepare('UPDATE dataflow_runs SET state=?,claim_id=NULL,owner_pid=NULL,lease_until=NULL,result=? WHERE event_id=?').run(state,result===null?null:encode(result,262144),r.eventId);
    return view(checked(t).find(x=>x.eventId===r.eventId));
   });
  }finally{clearInterval(timer);try{child?.close();}finally{active=false;}}
 }
 function inspect(eventId){return outcome(()=>{const r=refresh(now()).find(x=>x.eventId===eventId);return r?{record:view(r)}:{error:'DURABLE_DATAFLOW_INACTIVE'};});}
 function cancel(eventId){return outcome(()=>{
  const t=now(),r=refresh(t).find(x=>x.eventId===eventId);if(!r||!['awaiting_review','approved'].includes(r.state))return {error:'DURABLE_DATAFLOW_INACTIVE'};
  db.prepare('DELETE FROM dataflow_approvals WHERE event_id=?').run(eventId);
  db.prepare("UPDATE dataflow_runs SET state='cancelled' WHERE event_id=?").run(eventId);return {record:view(checked(t).find(x=>x.eventId===eventId))};
 });}
 // Exact cancellation is distinct from pending cancellation. A request is
 // not evidence of stopped execution; completion is fenced in the owner transaction.
 function requestStop(q){
  if(!exact(q,['eventId','reviewHash','confirmation'])||!label(q.eventId))deny('DURABLE_DATAFLOW_STOP_APPROVAL');
  return outcome(()=>{
   const t=now(),r=refresh(t).find(x=>x.eventId===q.eventId);
   if(!r||r.state!=='running')return {error:'DURABLE_DATAFLOW_INACTIVE'};
   if(q.reviewHash!==r.reviewHash||q.confirmation!=='STOP '+r.reviewHash)return {error:'DURABLE_DATAFLOW_STOP_APPROVAL'};
   if(r.stopRequestedAt===null)db.prepare('INSERT INTO dataflow_stop_requests VALUES(?,?,?,?)').run(r.eventId,r.claimId,r.reviewHash,t);
   return {record:view(checked(t).find(x=>x.eventId===r.eventId))};
  });
 }
 function recover(q){
  if(!exact(q,['eventId','confirmation'])||!label(q.eventId)||q.confirmation!=='MARK_DEAD_OWNER_INTERRUPTED')deny('DURABLE_DATAFLOW_RECOVERY_APPROVAL');
  return outcome(()=>{
   const t=now(),r=refresh(t).find(x=>x.eventId===q.eventId);
   if(!r||r.state!=='running')return {error:'DURABLE_DATAFLOW_INACTIVE'};
   if(active||!absent(r.ownerPid))return {error:'DURABLE_DATAFLOW_OWNER_LIVE'};
   if(unified&&db.prepare("UPDATE mission_telemetry SET finished_at=?,outcome='interrupted' WHERE event_id=? AND claim_id=? AND outcome='running'").run(t,r.eventId,r.claimId).changes!==1)deny('UNIFIED_TELEMETRY_CLAIM_LOST');
    db.prepare('DELETE FROM dataflow_stop_requests WHERE event_id=?').run(r.eventId);
    db.prepare("UPDATE dataflow_runs SET state='interrupted',claim_id=NULL,owner_pid=NULL,lease_until=NULL WHERE event_id=?").run(r.eventId);
   return {record:view(checked(t).find(x=>x.eventId===q.eventId))};
  });
 }
 function close(){if(active)deny('DURABLE_DATAFLOW_BUSY');if(!closed){db.close();closed=true;}}
 function summaries(){return tx(()=>refresh(now()).map(r=>({eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,createdAt:r.manifest.createdAt,expiresAt:r.manifest.expiresAt,approvedAt:r.approvedAt,...(r.stopRequestedAt===null?{}:{stopRequestedAt:r.stopRequestedAt}),...(unified?{kind:kindOf(r.manifest.dataflow)}:{}),verifiedTasks:r.result?.dataflowResult.tasks.filter(t=>kindOf(r.manifest.dataflow)==='native'||t.state==='verified').length??0,...(conditional||unified?{skippedTasks:r.result?.dataflowResult.skippedCount??0}:{}),resultHash:r.result?.resultHash??null})));}
 function status(){
  const rows=summaries(),counts={};
  for(const state of ['awaiting_review','approved','running','completed','failed','cancelled','expired','interrupted'])counts[state]=rows.filter(r=>r.state===state).length;
  return {retained:rows.length,capacity:MAX,remaining:MAX-rows.length,counts,byKind:{native:rows.filter(r=>r.kind==='native').length,conditional:rows.filter(r=>r.kind==='conditional').length},stopRequested:rows.filter(r=>r.stopRequestedAt!==undefined).length,maxConcurrentMissions:1,automaticRetry:false};
 }
 function telemetry(){return tx(()=>{const t=now(),rows=refresh(t);return summarizeMissionTelemetry(createMissionTelemetry(db,rows,t),rows,owner);});}
<<<<<<< HEAD
  return Object.freeze({prepare,approve,execute,dispatchNext,dispatchApproved,claimApproved,dispatchClaim,inspect,list:()=>tx(()=>refresh(now()).map(view)),summaries,approved,renewLease,failAttempt,deadLetters,cancel,requestStop,recover,close,...(unified?{status,previewSchedule,dispatchScheduled,telemetry,previewAdaptiveSchedule,dispatchAdaptive}:{})});
=======
 return Object.freeze({prepare,approve,execute,dispatchNext,inspect,list:()=>tx(()=>refresh(now()).map(view)),summaries,cancel,requestStop,recover,close,...(unified?{status,previewSchedule,dispatchScheduled,telemetry,leaseStatus,previewAdaptiveSchedule,dispatchAdaptive}:{})});
>>>>>>> ee1cd22 (feat(scheduler): persist heartbeat leases and fence stale unified mission completion)
}
