import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {createGraphSession,validateGraph} from './graph.mjs';
import {validateMission,verifyLocalReceipt} from './core.mjs';
import {backoffMs,classifyFailure,defaultRetryPolicy,validateRetryPolicy} from './retry-policy.mjs';
const APP=1163152729,LEASE=60000,REVIEW=300000,HEARTBEAT=20000,SCHEMA=6;
const deny=code=>{throw Error(code);};
// Failures that may be retried without a new review. Everything else is
// terminal: retrying a governance denial would be exactly the wrong answer.
const RETRYABLE=new Set(['WORKER_SPAWN_FAILED','WORKER_TRANSIENT','DISPATCH_TRANSIENT','LEASE_LOST_RETRYABLE']);
const DEFAULT_RETRY={maxAttempts:3,baseDelayMs:1000,maxDelayMs:30000,jitter:0.2};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const encode=(v,max)=>{const s=JSON.stringify(v);if(typeof s!=='string'||Buffer.byteLength(s,'utf8')>max||!isDeepStrictEqual(v,JSON.parse(s)))deny('DURABLE_INPUT_LIMIT');return s;};
// Graph snapshots retain manifest order, even when independent tasks finish out of order.
function verifiedTasks(graph, records) {
  return Array.isArray(records) && records.length === graph.tasks.length && graph.tasks.every((task, index) => {
   const record = records[index];
   return record?.id === task.id && record.state === 'verified' && record.error === null &&
    integer(record.threadId, 1, Number.MAX_SAFE_INTEGER) && verifyLocalReceipt(task, record.receipt);
  });
}
// Dedicated private local database. No public service, remote actions or implicit
// approvals. All dispatches claim persistent state before starting fixed workers.
export function openObjectiveQueue(path,{mode='locked',clock=Date.now,random=Math.random,retryPolicy}={}){
 if(mode!=='local-rehearsal')deny('OBJECTIVE_QUEUE_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||typeof clock!=='function'||typeof random!=='function')deny('INVALID_QUEUE_CONFIG');
 const policy=validateRetryPolicy(retryPolicy===undefined?defaultRetryPolicy():retryPolicy);
 try{if(!lstatSync(path).isFile())deny('INVALID_QUEUE_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 const active = new Map();
 let closed=false,localActive=0;
 const open=()=>{if(closed)deny('OBJECTIVE_QUEUE_CLOSED');};
 function tx(fn){open();db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
   try{
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    const migrateToSchema2=()=>{
     if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='cancellations'").get().n!==0)deny('UNSUPPORTED_QUEUE_SCHEMA');
     db.exec("CREATE TABLE cancellations (objective_id TEXT PRIMARY KEY REFERENCES objectives(id), actor TEXT NOT NULL, tenant TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('requested','acknowledged','abandoned')), requested_at INTEGER NOT NULL, acknowledged_at INTEGER) STRICT; CREATE INDEX cancellation_state ON cancellations(tenant,actor,state,requested_at); PRAGMA user_version=2;");
    };
    // Schema 3 adds durable per-task checkpoints. Existing rows keep their
    // meaning: no task of theirs was ever verified, so nothing is resumed.
    const migrateToSchema3=()=>{
     // A queue downgraded by an operator may already carry the newer table.
     // Its rows are kept: only schema 3 rows can hold checkpoints.
     const existing=db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='task_checkpoints'").get().n;
     if(existing===0)db.exec("CREATE TABLE task_checkpoints (objective_id TEXT NOT NULL REFERENCES objectives(id), task_id TEXT NOT NULL, receipt TEXT NOT NULL, thread_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(objective_id,task_id)) STRICT; CREATE INDEX checkpoint_objective ON task_checkpoints(objective_id);");
     db.exec('PRAGMA user_version=3;');
    };
    // Schema 4 adds claim fencing, attempt accounting and a dead-letter
    // ledger. Existing rows keep their meaning: they were never retried, so
    // their attempt count starts at zero and they have no dead letter.
    const migrateToSchema4=()=>{
     const columns=db.prepare('PRAGMA table_info(objectives)').all().map(c=>c.name);
     if(!columns.includes('fence'))db.exec("ALTER TABLE objectives ADD COLUMN fence INTEGER NOT NULL DEFAULT 0;");
     if(!columns.includes('attempts'))db.exec("ALTER TABLE objectives ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;");
     if(!columns.includes('next_attempt_at'))db.exec("ALTER TABLE objectives ADD COLUMN next_attempt_at INTEGER;");
     if(!columns.includes('last_error'))db.exec("ALTER TABLE objectives ADD COLUMN last_error TEXT;");
     if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='dead_letters'").get().n===0)
      db.exec("CREATE TABLE dead_letters (objective_id TEXT PRIMARY KEY REFERENCES objectives(id), error TEXT NOT NULL, attempts INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT; CREATE INDEX dead_letter_created ON dead_letters(created_at);");
     db.exec('PRAGMA user_version=4;');
    };
    const migrateToSchema5=()=>{
     const columns=db.prepare('PRAGMA table_info(objectives)').all().map(c=>c.name);
     if(!columns.includes('recovery_resume_hash'))db.exec("ALTER TABLE objectives ADD COLUMN recovery_resume_hash TEXT;");
     db.exec('PRAGMA user_version=5;');
    };
    // Schema 6 adds the two timestamps the queue needs to report its own
    // dispatch latency: when the objective was approved and when it was
    // dispatched. A row that predates them keeps its meaning: it was never
    // measured for dispatch latency, so the timestamps stay zero and the
    // queue reports no latency for it rather than a made-up one.
    const migrateToSchema6=()=>{
     const columns=db.prepare('PRAGMA table_info(objectives)').all().map(c=>c.name);
     if(!columns.includes('approved_at'))db.exec('ALTER TABLE objectives ADD COLUMN approved_at INTEGER NOT NULL DEFAULT 0;');
     if(!columns.includes('dispatched_at'))db.exec('ALTER TABLE objectives ADD COLUMN dispatched_at INTEGER NOT NULL DEFAULT 0;');
     db.exec('PRAGMA user_version=6;');
    };
    tx(()=>{
      const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
      if(app===0&&version===0){
       if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_QUEUE_DATABASE');
       db.exec("CREATE TABLE queue_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL) STRICT; INSERT INTO queue_clock VALUES(1,0); CREATE TABLE objectives (id TEXT PRIMARY KEY, actor TEXT NOT NULL, tenant TEXT NOT NULL, event_id TEXT NOT NULL, priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 2), graph TEXT NOT NULL, graph_hash TEXT NOT NULL, review_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('awaiting_review','approved','running','completed','failed','cancelled','expired','interrupted')), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, claim_id TEXT, lease_until INTEGER, result TEXT, error TEXT, UNIQUE(actor,tenant,event_id)) STRICT; CREATE INDEX objective_ready ON objectives(tenant,actor,state,priority,created_at,id); PRAGMA application_id=1163152729; PRAGMA user_version=1;");
       migrateToSchema2();
       migrateToSchema3();
       migrateToSchema4();
      }else if(app===APP&&version===1){
       // Schema 2 adds the durable cancellation ledger. Existing rows keep their
       // meaning: no cancellation was ever acknowledged for them.
       migrateToSchema2();
       migrateToSchema3();
       migrateToSchema4();
      }else if(app===APP&&version===2){
       migrateToSchema3();
       migrateToSchema4();
      }else if(app===APP&&version===3){
       migrateToSchema4();
      }else if(app!==APP||![4,5,SCHEMA].includes(version))deny('UNSUPPORTED_QUEUE_SCHEMA');
      if(version<5)migrateToSchema5();
      if(version<6)migrateToSchema6();
      if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('QUEUE_INTEGRITY_FAILED');
    });
   }catch(e){db.close();throw e;}
  // Persist clock high-water in the same transaction as each state transition.
  function now(){
   const t=clock(),prev=db.prepare('SELECT last_ms FROM queue_clock WHERE id=1').get().last_ms;
   if(!integer(t,0,Number.MAX_SAFE_INTEGER-REVIEW)||t<prev)deny('INVALID_CLOCK');
   db.prepare('UPDATE queue_clock SET last_ms=? WHERE id=1').run(t);return t;
  }
  function expire(owner,t){
   db.prepare("UPDATE objectives SET state='expired',updated_at=?,error='REVIEW_EXPIRED' WHERE actor=? AND tenant=? AND state IN ('awaiting_review','approved') AND expires_at<=?").run(t,owner.actor,owner.tenant,t);
  }
   function checkpointCount(id){
    return db.prepare('SELECT count(*) AS n FROM task_checkpoints WHERE objective_id=?').get(id).n;
   }
   // A run that executed no worker is only possible when every reviewed task
   // was already durably checkpointed. Anything else must show one worker.
   function validPeakWorkers(id,graph,peak){
    if(peak===1)return true;
    if(peak!==0)return false;
    return checkpointCount(id)===graph.tasks.length;
   }
    // Durable per-task checkpoints. A checkpoint is only accepted when the
    // reviewed task still verifies it, so a tampered row fails closed.
    function checkpointRows(id){
     return db.prepare('SELECT task_id,receipt,thread_id,created_at FROM task_checkpoints WHERE objective_id=? ORDER BY task_id').all(id);
    }
    function checkpointView(row,graph){
     const task=graph.tasks.find(t=>t.id===row.task_id);
     if(!task||!integer(row.thread_id,1,Number.MAX_SAFE_INTEGER))deny('CHECKPOINT_INTEGRITY');
     let receipt=null;
     try{receipt=JSON.parse(row.receipt);}catch{deny('CHECKPOINT_INTEGRITY');}
     if(!verifyLocalReceipt(task,receipt))deny('CHECKPOINT_INTEGRITY');
     return {taskId:row.task_id,receipt,threadId:row.thread_id,createdAt:row.created_at};
    }
    function view(r){
    if(!r)return null;
    const graph=JSON.parse(r.graph);
    let result=null;
    const manifest={schema:'eternyx-durable-objective-v1',scope:{actor:r.actor,tenant:r.tenant},eventId:r.event_id,priority:r.priority,graph};
    if(hash(graph)!==r.graph_hash||hash(manifest)!==r.review_hash)deny('QUEUE_RECORD_INTEGRITY');
    // Every durable checkpoint of this objective is re-verified against the
    // reviewed graph. A tampered checkpoint fails closed here, so it can
    // never be replayed as evidence by any read of this objective.
    for(const checkpoint of checkpointRows(r.id))checkpointView(checkpoint,graph);
    if ((r.state === 'completed') !== (r.result !== null)) deny('QUEUE_RESULT_INTEGRITY');
   if (r.result !== null) {
    try {
     result = JSON.parse(r.result);
     const {resultHash, ...body} = result;
     if (!exact(body, ['schema','runId','reviewHash','graphHash','tasks','peakWorkers','externalActions']) ||
         body.schema !== 'eternyx-durable-objective-result-v1' || body.runId !== r.id ||
         body.reviewHash !== r.review_hash || body.graphHash !== r.graph_hash || body.externalActions !== false ||
         !validPeakWorkers(r.id,graph,body.peakWorkers) || hash(body) !== resultHash || !verifiedTasks(graph, body.tasks)) deny('QUEUE_RESULT_INTEGRITY');
    } catch {
     deny('QUEUE_RESULT_INTEGRITY');
    }
   }
    // The objective id is the canonical mission id: it is the id the queue,
    // the supervisor, the checkpoints and the scheduler already agree on, so
    // every other subsystem can be joined to this mission by carrying it.
    return {id:r.id,missionId:r.id,manifest,reviewHash:r.review_hash,state:r.state,createdAt:r.created_at,updatedAt:r.updated_at,expiresAt:r.expires_at,leaseUntil:r.lease_until,approvedAt:r.approved_at,dispatchedAt:r.dispatched_at,result,error:r.error,fence:r.fence,attempts:r.attempts,nextAttemptAt:r.next_attempt_at};
  }
  function scope(ownerInput){
   open();if(!scopeOK(ownerInput))deny('INVALID_QUEUE_SCOPE');const owner=structuredClone(ownerInput);
   const row=id=>db.prepare('SELECT * FROM objectives WHERE actor=? AND tenant=? AND id=?').get(owner.actor,owner.tenant,id);
   function requireRow(id){if(typeof id!=='string'||id.length!==36)deny('OBJECTIVE_DENIED');const r=row(id);if(!r)deny('OBJECTIVE_DENIED');return r;}
   function submit(req){
    if(!exact(req,['eventId','priority','graph'])||!label(req.eventId)||!integer(req.priority,0,2))deny('INVALID_OBJECTIVE_REQUEST');
    const graph=structuredClone(req.graph),encoded=encode(graph,65536);validateGraph(graph);
    const manifest={schema:'eternyx-durable-objective-v1',scope:owner,eventId:req.eventId,priority:req.priority,graph},digest=hash(manifest);
    return tx(()=>{
     const t=now();expire(owner,t);
     const prior=db.prepare('SELECT * FROM objectives WHERE actor=? AND tenant=? AND event_id=?').get(owner.actor,owner.tenant,req.eventId);
     if(prior){if(prior.review_hash!==digest)deny('OBJECTIVE_EVENT_CONFLICT');return view(prior);}
     if(db.prepare('SELECT count(*) AS n FROM objectives').get().n>=128||db.prepare('SELECT count(*) AS n FROM objectives WHERE actor=? AND tenant=?').get(owner.actor,owner.tenant).n>=32)deny('OBJECTIVE_QUEUE_CAPACITY');
     const id=randomUUID();
     db.prepare("INSERT INTO objectives(id,actor,tenant,event_id,priority,graph,graph_hash,review_hash,state,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'awaiting_review',?,?,?)").run(id,owner.actor,owner.tenant,req.eventId,req.priority,encoded,hash(graph),digest,t,t+REVIEW,t);
     return view(row(id));
    });
   }
   function submitMission(req){
    if(!exact(req,['eventId','priority','mission']))deny('INVALID_OBJECTIVE_REQUEST');
    const mission=structuredClone(req.mission);validateMission(mission);
    return submit({eventId:req.eventId,priority:req.priority,graph:{objective:mission.objective,tasks:mission.tasks.map((task,i)=>({...task,dependsOn:i?[mission.tasks[i-1].id]:[]}))}});
   }
   function approve(req){
    if(!exact(req,['id','reviewHash','confirmation']))deny('INVALID_QUEUE_APPROVAL');
    return tx(()=>{
     const t=now();expire(owner,t);const r=requireRow(req.id);view(r);
     if(r.state!=='awaiting_review')deny('OBJECTIVE_INACTIVE');
     if(req.reviewHash!==r.review_hash||req.confirmation!=='APPROVE '+r.review_hash)deny('OBJECTIVE_APPROVAL_REQUIRED');
      db.prepare("UPDATE objectives SET state='approved',updated_at=?,approved_at=? WHERE id=?").run(t,t,r.id);return view(row(r.id));
    });
   }
   function cancel(id){
    return tx(()=>{const t=now();expire(owner,t);const r=requireRow(id);if(!['awaiting_review','approved'].includes(r.state))deny('OBJECTIVE_INACTIVE');
    // No worker was ever started, so this cancellation is confirmed now.
    db.prepare("INSERT OR IGNORE INTO cancellations(objective_id,actor,tenant,state,requested_at,acknowledged_at) VALUES(?,?,?,'acknowledged',?,?)").run(id,owner.actor,owner.tenant,t,t);
    db.prepare("UPDATE objectives SET state='cancelled',updated_at=? WHERE id=?").run(t,id);return view(row(id));});
   }
   // Request cancellation without claiming that the owning process has stopped.
   function requestCancellation(id) {
    const record=tx(()=>{
     const t=now(),r=requireRow(id);view(r);
     if(r.state!=='running')deny('OBJECTIVE_INACTIVE');
     // The ledger records the request durably, before any worker observes it.
     db.prepare("INSERT OR IGNORE INTO cancellations(objective_id,actor,tenant,state,requested_at,acknowledged_at) VALUES(?,?,?,'requested',?,NULL)").run(id,owner.actor,owner.tenant,t);
     if(r.error!=='CANCEL_REQUESTED')db.prepare("UPDATE objectives SET error='CANCEL_REQUESTED',updated_at=? WHERE id=?").run(t,id);
     return view(row(id));
    });
    const run=active.get(id);
    if(run)run.stop();
    return record;
  }
   // Durable cancellation state for one objective, scoped to its owner.
   function cancellationView(row){
    if(!row)return null;
    const acknowledged=row.state==='acknowledged';
    if(acknowledged!==(row.acknowledged_at!==null&&row.acknowledged_at!==undefined))deny('CANCELLATION_INTEGRITY');
    if(!integer(row.requested_at,0,Number.MAX_SAFE_INTEGER))deny('CANCELLATION_INTEGRITY');
    return {id:row.objective_id,state:row.state,requestedAt:row.requested_at,acknowledgedAt:row.acknowledged_at??null};
   }
   function cancellation(id){
    return tx(()=>{
     const t=now();expire(owner,t);requireRow(id);
     return cancellationView(db.prepare('SELECT * FROM cancellations WHERE objective_id=? AND actor=? AND tenant=?').get(id,owner.actor,owner.tenant));
    });
   }
   function listCancellations(){
    return tx(()=>{
     const t=now();expire(owner,t);
     return db.prepare('SELECT * FROM cancellations WHERE actor=? AND tenant=? ORDER BY requested_at,objective_id').all(owner.actor,owner.tenant).map(cancellationView);
    });
   }
   async function cancelRunning(id) {
    const record = requireRow(id);
    const run = active.get(id);
    if (record.state !== 'running' || !run || run.token !== record.claim_id) deny('OBJECTIVE_NOT_RUNNING_HERE');
    requestCancellation(id);
    await run.stop();
    return inspect(id);
   }
   function list(){return tx(()=>{const t=now();expire(owner,t);return db.prepare('SELECT * FROM objectives WHERE actor=? AND tenant=? ORDER BY priority DESC,created_at,id').all(owner.actor,owner.tenant).map(view);});}
   // Creation order is the row's own insertion order. No clock tie can reorder
   // it and rows are never deleted, so the sequence stays durable across
   // restarts. The sequence number is the row's insertion index.
   function listByCreation(){return tx(()=>{const t=now();expire(owner,t);return db.prepare('SELECT rowid AS creation_sequence,* FROM objectives WHERE actor=? AND tenant=? ORDER BY creation_sequence').all(owner.actor,owner.tenant).map(r=>({...view(r),creationSequence:r.creation_sequence}));});}
   function inspect(id){return tx(()=>{const t=now();expire(owner,t);return view(requireRow(id));});}
    // Checkpoints recorded for one objective, in manifest order.
   function checkpoints(id){
    return tx(()=>{
     const t=now();expire(owner,t);const r=requireRow(id);const graph=JSON.parse(r.graph);
     return checkpointRows(r.id).map(row=>checkpointView(row,graph));
    });
   }
   // Durable checkpoint of one verified task. Only the current claim owner may
   // write, so a recovered claim can never accept late checkpoints.
   function recordCheckpoint(req){
    if(!exact(req,['id','token','taskId','receipt','threadId']))deny('INVALID_CHECKPOINT');
    return tx(()=>{
     const t=now();const r=requireRow(req.id);
     if(r.state!=='running'||r.claim_id!==req.token)deny('CLAIM_NOT_OWNED');
     const graph=JSON.parse(r.graph);
     const task=graph.tasks.find(x=>x.id===req.taskId);
     if(!task||!integer(req.threadId,1,Number.MAX_SAFE_INTEGER)||!verifyLocalReceipt(task,req.receipt))deny('INVALID_CHECKPOINT');
     db.prepare('INSERT OR REPLACE INTO task_checkpoints(objective_id,task_id,receipt,thread_id,created_at) VALUES(?,?,?,?,?)').run(r.id,req.taskId,encode(req.receipt,65536),req.threadId,t);
     return {taskId:req.taskId,threadId:req.threadId,createdAt:t};
    });
   }
   // Checkpoint map for a claimed objective, validated against the graph.
   function checkpointMap(id,graph){
    const map={};
    for(const row of checkpointRows(id)){
     const record=checkpointView(row,graph);
     map[record.taskId]={receipt:record.receipt,threadId:record.threadId};
    }
    return map;
   }
   // Reviewed resume. An interrupted objective may only continue after a fresh
   // explicit approval; the checkpoints decide which tasks still run.
   function resume(req){
    const linked=exact(req,['id','reviewHash','confirmation','fence','checkpointHash','reconciliationHash']);
    const bound=linked||exact(req,['id','reviewHash','confirmation','fence','checkpointHash']);
    if(!bound&&!exact(req,['id','reviewHash','confirmation']))deny('INVALID_QUEUE_APPROVAL');
    if(linked&&(typeof req.reconciliationHash!=='string'||!/^[a-f0-9]{64}$/.test(req.reconciliationHash)))deny('INVALID_QUEUE_APPROVAL');
    return tx(()=>{
     const t=now();expire(owner,t);const r=requireRow(req.id);view(r);
     if(r.state!=='interrupted'&&!(linked&&r.state==='approved'))deny('OBJECTIVE_INACTIVE');
     if(req.reviewHash!==r.review_hash||req.confirmation!=='RESUME '+r.review_hash)deny('OBJECTIVE_APPROVAL_REQUIRED');
     const checkpoints=checkpointRows(r.id);
     if(checkpoints.length===0)deny('OBJECTIVE_NOT_RESUMABLE');
     if(bound&&(r.fence!==req.fence||hash(checkpoints.map(c=>checkpointView(c,JSON.parse(r.graph))))!==req.checkpointHash))deny('OBJECTIVE_RECOVERY_EVIDENCE_CHANGED');
     if(r.state==='approved'){
      if(r.recovery_resume_hash!==req.reconciliationHash)deny('OBJECTIVE_RECOVERY_RECEIPT_MISMATCH');
      return view(r); // Do not extend the original approval or execute work.
     }
     if(bound&&r.error!=='CLAIM_EXPIRED')deny('OBJECTIVE_RECOVERY_EVIDENCE_CHANGED');
      // A resumed objective is approved again, so its dispatch latency is
      // measured from this approval and not from the one that was interrupted.
      db.prepare("UPDATE objectives SET state='approved',updated_at=?,error=NULL,expires_at=?,recovery_resume_hash=?,approved_at=?,dispatched_at=0 WHERE id=?").run(t,t+REVIEW,linked?req.reconciliationHash:null,t,r.id);
     return view(row(r.id));
    });
   }
   function recoveryResumeReceipt(id){
    return tx(()=>{const t=now();expire(owner,t);const r=requireRow(id);view(r);return r.state==='approved'?r.recovery_resume_hash:null;});
   }
    // Renew the lease of a live claim. A worker that is healthy but slow must
    // not be interrupted just because it takes longer than one lease period.
    // Only the current claim owner may renew, and a claim whose fence was
    // taken over is refused.
    function renewLease(req){
     if(!exact(req,['id','token']))deny('INVALID_LEASE_RENEWAL');
     return tx(()=>{
      const t=now(),r=requireRow(req.id);
      if(r.state!=='running'||r.claim_id!==req.token)deny('CLAIM_NOT_OWNED');
      const until=t+LEASE;
      db.prepare('UPDATE objectives SET lease_until=?,updated_at=? WHERE id=?').run(until,t,r.id);
      return {id:r.id,leaseUntil:until,fence:r.fence,attempts:r.attempts};
     });
    }
    // Record a failed attempt. A failure that happened before any task was
    // verified may be retried under the same review, because nothing was
    // executed. A failure after partial work is terminal: repeating it would
    // be the runtime re-authorising reviewed work on its own.
    function failAttempt(req){
     if(!exact(req,['id','token','error'])||typeof req.error!=='string'||req.error.length===0||req.error.length>128)deny('INVALID_QUEUE_FAILURE');
     return tx(()=>{
      const t=now(),r=requireRow(req.id);
      if(r.state!=='running'||r.claim_id!==req.token)return view(r);
      const kind=classifyFailure(req.error);
      const executed=checkpointCount(r.id)>0;
      const retryable=kind==='retryable'&&!executed&&r.attempts<policy.maxAttempts;
      if(retryable){
       const delay=backoffMs(r.attempts,policy,random);
       db.prepare("UPDATE objectives SET state='approved',updated_at=?,error=?,claim_id=NULL,lease_until=NULL,next_attempt_at=? WHERE id=?").run(t,req.error,t+delay,r.id);
       return {id:r.id,state:'approved',retry:true,delayMs:delay,nextAttemptAt:t+delay,error:req.error};
      }
      const reason=executed?'PARTIAL_WORK_NOT_RETRYABLE':kind==='terminal'?'TERMINAL_FAILURE':'RETRY_BUDGET_EXHAUSTED';
      db.prepare("UPDATE objectives SET state='failed',updated_at=?,error=?,claim_id=NULL,lease_until=NULL,last_error=? WHERE id=?").run(t,req.error,req.error,r.id);
      db.prepare('INSERT OR REPLACE INTO dead_letters(objective_id,error,attempts,created_at) VALUES(?,?,?,?)').run(r.id,reason,r.attempts,t);
      return {id:r.id,state:'failed',retry:false,reason,error:req.error};
     });
    }
    // Dead-lettered objectives. Each row records why the work stopped and how
    // many attempts it consumed, so a human can review it without guessing.
    function deadLetters(){
     return tx(()=>{const t=now();expire(owner,t);return db.prepare('SELECT objective_id,error,attempts,created_at FROM dead_letters WHERE objective_id IN (SELECT id FROM objectives WHERE actor=? AND tenant=?) ORDER BY created_at,objective_id').all(owner.actor,owner.tenant);});
    }
    function recoverExpired(){
    return tx(()=>{
     const t=now();expire(owner,t);
     const expired = db.prepare("SELECT id,claim_id FROM objectives WHERE actor=? AND tenant=? AND state='running' AND lease_until<=?").all(owner.actor,owner.tenant,t);
      const interrupt = db.prepare("UPDATE objectives SET state='interrupted',updated_at=?,error='CLAIM_EXPIRED',claim_id=NULL WHERE id=?");
      const abandon = db.prepare("UPDATE cancellations SET state='abandoned' WHERE objective_id=? AND state='requested'");
      let interrupted = 0;
      for (const claim of expired) {
       // Old v1 UUID-only claims retain their historical recovery semantics.
       const parts = claim.claim_id?.split(':');
       if (parts?.length === 2) {
        const pid = Number(parts[0]);
        if (!Number.isSafeInteger(pid) || pid < 1) continue;
        try { process.kill(pid, 0); continue; }
        catch (error) { if (error.code !== 'ESRCH') continue; }
       }
       interrupted += Number(interrupt.run(t,claim.id).changes);
       // A pending request on a lost process is never acknowledged as cancelled.
       abandon.run(claim.id);
      }
     return {interrupted,retried:0};
    });
   }
    // Claim the next approved objective for this owner. The claim is durable
    // before any worker starts, and it is the only way to hold a slot.
    // A retry that is waiting out its backoff is not claimable yet.
    function takeClaim(targetId){
     const t=now();expire(owner,t);
     // Fixed two running claims across the entire database; no automatic
     // reclamation or retries. Expired claims occupy slots until reviewed recovery.
     if(db.prepare("SELECT count(*) AS n FROM objectives WHERE state='running'").get().n>=2)deny('OBJECTIVE_QUEUE_BUSY');
     const r=targetId===undefined
      ? db.prepare("SELECT * FROM objectives WHERE actor=? AND tenant=? AND state='approved' AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY priority DESC,created_at,id LIMIT 1").get(owner.actor,owner.tenant,t)
      : db.prepare("SELECT * FROM objectives WHERE actor=? AND tenant=? AND id=? AND state='approved' AND (next_attempt_at IS NULL OR next_attempt_at<=?)").get(owner.actor,owner.tenant,targetId,t);
     if(!r)return null;
     const v=view(r);validateGraph(v.manifest.graph);
     // The fence is monotonic per objective. A claim that was taken over can
     // never be written by the previous holder again.
     const token=process.pid+':'+randomUUID(),fence=r.fence+1;
      db.prepare("UPDATE objectives SET state='running',claim_id=?,lease_until=?,updated_at=?,fence=?,attempts=attempts+1,next_attempt_at=NULL,dispatched_at=? WHERE id=?").run(token,t+LEASE,t,fence,t,r.id);
     return {id:r.id,token,graph:v.manifest.graph,graphHash:r.graph_hash,reviewHash:r.review_hash,deadline:t+LEASE,checkpoints:checkpointMap(r.id,v.manifest.graph),fence,attempts:r.attempts+1};
    }
    function claimNext(targetId){
     return tx(()=>takeClaim(targetId));
    }
   // Terminal settlement of a claim. The slot is only released by this
   // durable write, so replacement work is admitted afterwards, never before.
   function settle(req){
    if(!exact(req,['id','token','outcome','result','error'])||!['completed','failed','interrupted','cancelled'].includes(req.outcome))deny('INVALID_QUEUE_SETTLEMENT');
    if(req.outcome==='completed'&&req.result===null)deny('INVALID_QUEUE_SETTLEMENT');
    if(req.outcome!=='completed'&&req.result!==null)deny('INVALID_QUEUE_SETTLEMENT');
    return tx(()=>{
     const t=now(),r=requireRow(req.id);
     // Late settlement never revives a recovered or expired claim.
     if(r.state!=='running'||r.claim_id!==req.token)return view(r);
     if(req.outcome==='completed'){
      const graph=JSON.parse(r.graph);
      if(!req.result||!exact(req.result,['schema','runId','reviewHash','graphHash','tasks','peakWorkers','externalActions']))deny('QUEUE_RESULT_INTEGRITY');
      const body=req.result;
      if(body.schema!=='eternyx-durable-objective-result-v1'||body.runId!==r.id||body.reviewHash!==r.review_hash||body.graphHash!==r.graph_hash||body.externalActions!==false)deny('QUEUE_RESULT_INTEGRITY');
      if(!validPeakWorkers(r.id,graph,body.peakWorkers)||!verifiedTasks(graph,body.tasks))deny('QUEUE_RESULT_INTEGRITY');
      const stored=encode({...body,resultHash:hash(body)},131072);
      db.prepare("UPDATE objectives SET state='completed',updated_at=?,result=?,error=NULL,claim_id=NULL,lease_until=NULL WHERE id=?").run(t,stored,r.id);
      return view(row(r.id));
     }
     if(req.outcome==='cancelled'){
      db.prepare("UPDATE objectives SET state='cancelled',updated_at=?,error='CANCELLED',claim_id=NULL,lease_until=NULL WHERE id=?").run(t,r.id);
      // The request is acknowledged only now: the worker stopped, cleanup
      // finished and the durable state is terminal.
      db.prepare("UPDATE cancellations SET state='acknowledged',acknowledged_at=? WHERE objective_id=? AND state='requested'").run(t,r.id);
      return view(row(r.id));
     }
     if(req.outcome==='interrupted'){
      db.prepare("UPDATE objectives SET state='interrupted',updated_at=?,error=?,claim_id=NULL,lease_until=NULL WHERE id=?").run(t,typeof req.error==='string'?req.error:'CLAIM_EXPIRED',r.id);
      // A pending request on a lost worker is never acknowledged as cancelled.
      db.prepare("UPDATE cancellations SET state='abandoned' WHERE objective_id=? AND state='requested'").run(r.id);
      return view(row(r.id));
     }
     db.prepare("UPDATE objectives SET state='failed',updated_at=?,error=?,claim_id=NULL,lease_until=NULL WHERE id=?").run(t,typeof req.error==='string'?req.error:'OBJECTIVE_WORKER_FAILED',r.id);
     return view(row(r.id));
    });
   }
    // Run a claim that was already taken. The claim is the authority: only
    // its holder may write, and only until its lease is lost.
    async function runClaim(claim){
     localActive++;let result=null,error=null,cancelled=false,cleanupFailed=false,timer=null,heartbeat=null;
     let finish;
     const settled = new Promise(resolve => { finish = resolve; });
     try{
      const worker=createGraphSession(claim.graph,{context:{...owner,resource:'local-compute'},maxParallel:1,timeoutMs:5000,clock,
       checkpoints:claim.checkpoints,
       onTaskVerified:async(taskId,receipt,threadId)=>{
        // Each verified task is durably checkpointed before the next task runs.
        recordCheckpoint({id:claim.id,token:claim.token,taskId,receipt,threadId});
       }});
      // Prior durable approval is bound to graph, scope, event and priority.
      worker.approve(claim.graphHash,LEASE);
      active.set(claim.id, {token:claim.token, stop() {
       if (!cancelled) { cancelled=true; if(['approved','executing'].includes(worker.snapshot().state))worker.cancel(); }
       return settled;
      }});
      const observe=()=>{try{
       const r=requireRow(claim.id);
       if(r.state!=='running'||r.claim_id!==claim.token||r.error==='CANCEL_REQUESTED')active.get(claim.id)?.stop();
      }catch{active.get(claim.id)?.stop();}};
      // The lease is renewed while the worker runs, so a healthy long task is
      // not interrupted merely because it outlived one lease period.
      heartbeat=setInterval(()=>{try{renewLease({id:claim.id,token:claim.token});}catch{}},HEARTBEAT);heartbeat.unref();
      const execution=worker.execute();
      timer=setInterval(observe,20);observe();
      const done=await execution;
      cleanupFailed=done.tasks.some(t=>t.error==='WORKER_CLEANUP_FAILED');
      if(cleanupFailed)deny('OBJECTIVE_WORKER_CLEANUP_FAILED');
      if(done.state!=='completed'||done.reviewHash!==claim.graphHash||!verifiedTasks(claim.graph,done.tasks))deny('OBJECTIVE_WORKER_FAILED');
      const body={schema:'eternyx-durable-objective-result-v1',runId:claim.id,reviewHash:claim.reviewHash,graphHash:claim.graphHash,tasks:done.tasks,peakWorkers:done.peakWorkers,externalActions:false};
      result=encode({...body,resultHash:hash(body)},131072);
     }catch{error='OBJECTIVE_WORKER_FAILED';}
     finally{if(timer!==null)clearInterval(timer);if(heartbeat!==null)clearInterval(heartbeat);}
     try{
      return tx(()=>{
       const t=now(),r=requireRow(claim.id);
       // Late completion never revives a recovered or expired claim.
       if(r.state!=='running'||r.claim_id!==claim.token)return view(r);
       if(cleanupFailed)return view(r); // Retain the slot while cleanup is uncertain.
        if(r.error==='CANCEL_REQUESTED'){
         db.prepare("UPDATE objectives SET state='cancelled',updated_at=?,error='CANCELLED',claim_id=NULL,lease_until=NULL WHERE id=?").run(t,r.id);
         // The request is acknowledged only now: the worker stopped, cleanup
         // finished and the durable state is terminal.
         db.prepare("UPDATE cancellations SET state='acknowledged',acknowledged_at=? WHERE objective_id=? AND state='requested'").run(t,r.id);
        }
       else if(cancelled){db.prepare("UPDATE objectives SET state='failed',updated_at=?,error='OBJECTIVE_WORKER_FAILED',claim_id=NULL WHERE id=?").run(t,r.id);}
       else if(t>=claim.deadline){db.prepare("UPDATE objectives SET state='interrupted',updated_at=?,error='CLAIM_EXPIRED',claim_id=NULL WHERE id=?").run(t,r.id);}
       else db.prepare("UPDATE objectives SET state=?,updated_at=?,result=?,error=?,claim_id=NULL WHERE id=?").run(error?'failed':'completed',t,result,error,r.id);
       return view(row(r.id));
      });
     }finally{active.delete(claim.id);finish();localActive--;}
    }
    async function dispatchNext(){
     const claim=tx(takeClaim);
     if(!claim)return null;
     return runClaim(claim);
    }
    // Run a specific claimed objective. Used by the shared scheduler, which
    // decides which queue gets the next slot.
    async function dispatchClaim(claim){
     if(!claim||typeof claim.id!=='string'||typeof claim.token!=='string')deny('INVALID_QUEUE_CLAIM');
     const held=tx(()=>{const r=requireRow(claim.id);return r.state==='running'&&r.claim_id===claim.token;});
     if(!held)deny('CLAIM_NOT_OWNED');
     return runClaim(claim);
    }
    return Object.freeze({submit,submitMission,approve,cancel,cancelRunning,requestCancellation,cancellation,listCancellations,list,listByCreation,inspect,recoverExpired,dispatchNext,dispatchClaim,claimNext,settle,recordCheckpoint,checkpoints,resume,recoveryResumeReceipt,renewLease,failAttempt,deadLetters});
  }
  function close(){if(closed)return;if(localActive)deny('OBJECTIVE_QUEUE_ACTIVE');db.close();closed=true;}
  return Object.freeze({scope,close});
}
