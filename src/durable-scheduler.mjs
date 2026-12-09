import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {classifyFailure,defaultRetryPolicy,validateRetryPolicy,backoffMs} from './retry-policy.mjs';

const APP=1163152761,LEASE=60000,HEARTBEAT=20000,SCHEMA=1;
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const GENESIS='0'.repeat(64);
const sha=v=>createHash('sha256').update(v).digest('hex');

// One scheduler owns every durable queue. Each queue keeps its own truth about
// what ran; this ledger owns the shared truth about who may run what, for how
// long, and how many times.
//
// Two rules make the ledger meaningful:
//   1. A lease is fenced. Every claim carries a monotonically increasing fence
//      token. A worker that was paused past its lease and comes back cannot
//      renew or settle, because the fence it holds is no longer the current
//      one. Without this, a resurrected zombie could overwrite the work of
//      the worker that legitimately took over.
//   2. A failure is classified, not guessed. Retryable failures are retried
//      with jittered backoff until the budget is spent; terminal failures go
//      straight to the dead-letter ledger and are never run again.
export function openDurableScheduler(path,{mode='locked',clock=Date.now,random=Math.random,policy}={}){
 if(mode!=='local-rehearsal')deny('SCHEDULER_LOCKED');
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||typeof clock!=='function'||typeof random!=='function')deny('INVALID_SCHEDULER_CONFIG');
 const retryPolicy=validateRetryPolicy(policy===undefined?defaultRetryPolicy():policy);
 try{if(!lstatSync(path).isFile())deny('INVALID_SCHEDULER_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 const open=()=>{if(closed)deny('SCHEDULER_CLOSED');};
 function tx(fn){open();db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_SCHEDULER_DATABASE');
    db.exec("CREATE TABLE scheduler_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO scheduler_meta VALUES(1,0,'"+GENESIS+"'); CREATE TABLE work_items(store TEXT NOT NULL,work_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','leased','settled','dead')),fence INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,lease_until INTEGER,claim_id TEXT,next_attempt_at INTEGER,last_error TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(store,work_id)) STRICT; CREATE INDEX work_ready ON work_items(state,next_attempt_at,store,work_id); CREATE TABLE scheduler_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,store TEXT NOT NULL,work_id TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL,payload_hash TEXT NOT NULL,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL) STRICT; CREATE TRIGGER scheduler_event_no_update BEFORE UPDATE ON scheduler_events BEGIN SELECT RAISE(ABORT,'SCHEDULER_APPEND_ONLY'); END; CREATE TRIGGER scheduler_event_no_delete BEFORE DELETE ON scheduler_events BEGIN SELECT RAISE(ABORT,'SCHEDULER_APPEND_ONLY'); END; PRAGMA application_id=1163152761; PRAGMA user_version=1;");
   }else if(app!==APP||version!==SCHEMA)deny('UNSUPPORTED_SCHEDULER_SCHEMA');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('SCHEDULER_INTEGRITY_FAILED');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),prev=db.prepare('SELECT last_ms FROM scheduler_meta WHERE id=1').get().last_ms;
  if(!integer(t,0,Number.MAX_SAFE_INTEGER-3600000)||t<prev)deny('INVALID_CLOCK');
  db.prepare('UPDATE scheduler_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 function appendEvent(store,workId,kind,detail){
  const serialized=JSON.stringify(detail??null);
  const payloadHash=sha(serialized);
  const t=now();
  const meta=db.prepare('SELECT head_hash FROM scheduler_meta WHERE id=1').get();
  const seq=(db.prepare('SELECT coalesce(max(seq),0) AS s FROM scheduler_events').get().s)+1;
  const entryHash=sha(['scheduler-v1',seq,t,store,workId,kind,payloadHash,meta.head_hash].join('\u0000'));
  db.prepare('INSERT INTO scheduler_events(seq,at,store,work_id,kind,detail,payload_hash,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(seq,t,store,workId,kind,serialized,payloadHash,meta.head_hash,entryHash);
  db.prepare('UPDATE scheduler_meta SET head_hash=? WHERE id=1').run(entryHash);
  return {seq,at:t,kind,entryHash};
 }
 function item(store,workId){
  return db.prepare('SELECT * FROM work_items WHERE store=? AND work_id=?').get(store,workId);
 }
 function upsertPending(store,workId,t){
  const row=item(store,workId);
  if(row)return row;
  db.prepare("INSERT INTO work_items(store,work_id,state,fence,attempts,lease_until,claim_id,next_attempt_at,last_error,updated_at) VALUES(?,?,'pending',0,0,NULL,NULL,?,NULL,?)").run(store,workId,t,t);
  return item(store,workId);
 }
 const adapters=new Map();
 function register(adapter){
  if(!adapter||typeof adapter!=='object'||!label(adapter.kind))deny('INVALID_SCHEDULER_ADAPTER');
  if(typeof adapter.ready!=='function'||typeof adapter.claim!=='function'||typeof adapter.execute!=='function')deny('INVALID_SCHEDULER_ADAPTER');
  if(adapters.has(adapter.kind))deny('SCHEDULER_ADAPTER_DUPLICATE');
  adapters.set(adapter.kind,adapter);
  return adapter.kind;
 }
 // Claim a work item. The fence increments on every claim, so a previous
 // holder of the same item can never renew or settle it again.
 function claim(store,workId){
  if(!label(store)||!label(workId))deny('INVALID_SCHEDULER_WORK');
  return tx(()=>{
   const t=now(),row=upsertPending(store,workId,t);
   if(row.state==='dead')deny('WORK_ITEM_DEAD_LETTERED');
   if(row.state==='leased')deny(row.lease_until>t?'WORK_ITEM_ALREADY_LEASED':'SCHEDULER_LEASE_EXPIRED');
   if(row.state==='pending'&&row.last_error==='LEASE_EXPIRED')deny('SCHEDULER_RECONCILIATION_REQUIRED');
   if(row.attempts>=retryPolicy.maxAttempts&&row.state==='pending')deny('RETRY_BUDGET_EXHAUSTED');
   if(row.state==='settled')deny('WORK_ITEM_ALREADY_SETTLED');
   if(row.next_attempt_at!==null&&row.next_attempt_at>t)deny('WORK_ITEM_NOT_YET_DUE');
   const fence=row.fence+1,claimId=randomUUID(),leaseUntil=t+LEASE;
   db.prepare("UPDATE work_items SET state='leased',fence=?,attempts=attempts+1,lease_until=?,claim_id=?,updated_at=? WHERE store=? AND work_id=?").run(fence,leaseUntil,claimId,t,store,workId);
   appendEvent(store,workId,'claimed',{fence,claimId,leaseUntil,attempt:row.attempts+1});
   return {store,workId,fence,claimId,leaseUntil,attempt:row.attempts+1};
  });
 }
 // Renew a lease. A claim that lost its fence is refused: the work it was
 // doing is no longer authoritative.
 function renew(claim){
  if(!claim||!exact(claim,['store','workId','fence','claimId','leaseUntil','attempt']))deny('INVALID_SCHEDULER_CLAIM');
  return tx(()=>{
   const t=now(),row=item(claim.store,claim.workId);
   if(!row||row.state!=='leased')deny('SCHEDULER_CLAIM_LOST');
   if(row.fence!==claim.fence||row.claim_id!==claim.claimId)deny('SCHEDULER_CLAIM_LOST');
   if(t>=row.lease_until)deny('SCHEDULER_LEASE_EXPIRED');
   const leaseUntil=t+LEASE;
   db.prepare('UPDATE work_items SET lease_until=?,updated_at=? WHERE store=? AND work_id=?').run(leaseUntil,t,claim.store,claim.workId);
   appendEvent(claim.store,claim.workId,'renewed',{fence:claim.fence,leaseUntil});
   return leaseUntil;
  });
 }
 function settle(claim,outcome,detail={}){
  if(!claim||typeof outcome!=='string')deny('INVALID_SCHEDULER_CLAIM');
  return tx(()=>{
   const t=now(),row=item(claim.store,claim.workId);
   if(!row||row.state!=='leased'||row.fence!==claim.fence||row.claim_id!==claim.claimId)deny('SCHEDULER_CLAIM_LOST');
   if(t>=row.lease_until)deny('SCHEDULER_LEASE_EXPIRED');
   if(outcome==='completed'){
    db.prepare("UPDATE work_items SET state='settled',lease_until=NULL,claim_id=NULL,next_attempt_at=NULL,last_error=NULL,updated_at=? WHERE store=? AND work_id=?").run(t,claim.store,claim.workId);
    appendEvent(claim.store,claim.workId,'settled',{fence:claim.fence,...detail});
    return {state:'settled'};
   }
   if(outcome!=='failed'&&outcome!=='interrupted')deny('INVALID_SCHEDULER_OUTCOME');
   const error=typeof detail.error==='string'&&detail.error.length>0&&detail.error.length<=128?detail.error:'WORKER_TRANSIENT';
   const kind=classifyFailure(error);
   const attempt=row.attempts;
   if(outcome==='interrupted'){
    // An interrupted claim is ambiguous: the worker may have done work before
    // it died. It is never auto-retried, because that would be the runtime
    // deciding to repeat reviewed work nobody re-authorised.
    db.prepare("UPDATE work_items SET state='dead',lease_until=NULL,claim_id=NULL,next_attempt_at=NULL,last_error=?,updated_at=? WHERE store=? AND work_id=?").run(error,t,claim.store,claim.workId);
    appendEvent(claim.store,claim.workId,'dead_lettered',{fence:claim.fence,reason:'AMBIGUOUS_INTERRUPTION',error});
    return {state:'dead',reason:'AMBIGUOUS_INTERRUPTION',error};
   }
   if(kind==='terminal'||attempt>=retryPolicy.maxAttempts){
    const reason=kind==='terminal'?'TERMINAL_FAILURE':'RETRY_BUDGET_EXHAUSTED';
    db.prepare("UPDATE work_items SET state='dead',lease_until=NULL,claim_id=NULL,next_attempt_at=NULL,last_error=?,updated_at=? WHERE store=? AND work_id=?").run(error,t,claim.store,claim.workId);
    appendEvent(claim.store,claim.workId,'dead_lettered',{fence:claim.fence,reason,error,attempt});
    return {state:'dead',reason,error};
   }
   const delay=backoffMs(attempt,retryPolicy,random),nextAttemptAt=t+delay;
   db.prepare("UPDATE work_items SET state='pending',lease_until=NULL,claim_id=NULL,next_attempt_at=?,last_error=?,updated_at=? WHERE store=? AND work_id=?").run(nextAttemptAt,error,t,claim.store,claim.workId);
   appendEvent(claim.store,claim.workId,'retry_scheduled',{fence:claim.fence,error,attempt,delayMs:delay,nextAttemptAt});
   return {state:'pending',retry:true,delayMs:delay,nextAttemptAt,error};
  });
 }
 // Release a claim without counting it as a failure. Used when the queue
 // itself refused the claim: the work was not attempted, so it must not
 // consume the retry budget.
 function release(claim){
  if(!claim)deny('INVALID_SCHEDULER_CLAIM');
  return tx(()=>{
   const t=now(),row=item(claim.store,claim.workId);
   if(!row||row.state!=='leased'||row.fence!==claim.fence||row.claim_id!==claim.claimId)deny('SCHEDULER_CLAIM_LOST');
   if(t>=row.lease_until)deny('SCHEDULER_LEASE_EXPIRED');
   db.prepare("UPDATE work_items SET state='pending',lease_until=NULL,claim_id=NULL,attempts=attempts-1,updated_at=? WHERE store=? AND work_id=?").run(t,claim.store,claim.workId);
   appendEvent(claim.store,claim.workId,'released',{fence:claim.fence});
   return {state:'pending'};
  });
 }
 // Expiry is not evidence that work did not execute. Quarantine rather
 // than making the same work eligible again. Also catch legacy pending
 // rows produced by the old expiry recovery path.
 function recoverExpired(){
  return tx(()=>{
   const t=now();
   const rows=db.prepare("SELECT * FROM work_items WHERE (state='leased' AND lease_until<=?) OR (state='pending' AND last_error='LEASE_EXPIRED')").all(t);
   for(const row of rows){
    db.prepare("UPDATE work_items SET state='dead',lease_until=NULL,claim_id=NULL,next_attempt_at=NULL,last_error='AMBIGUOUS_LEASE_EXPIRY',updated_at=? WHERE store=? AND work_id=?").run(t,row.store,row.work_id);
    appendEvent(row.store,row.work_id,'lease_expired',{fence:row.fence,attempt:row.attempts,reason:'AMBIGUOUS_INTERRUPTION',automaticRetry:false});
   }
   return {recovered:rows.length,quarantined:rows.length};
  });
 }
 // This report is for operator review; it never reopens a work item or
 // asserts that the underlying worker has stopped.
 function reconciliationStatus(){
  return tx(()=>{const t=now();return {automaticRetry:false,reviewRequired:db.prepare("SELECT store,work_id,state,fence,attempts,last_error FROM work_items WHERE (state='leased' AND lease_until<=?) OR (state='pending' AND last_error='LEASE_EXPIRED') OR (state='dead' AND last_error='AMBIGUOUS_LEASE_EXPIRY') ORDER BY store,work_id").all(t)};});
 }
 function admissionTime(){return tx(()=>now());}
 function status(){
  return tx(()=>{
   const t=now();
   const counts={pending:0,leased:0,settled:0,dead:0};
   for(const row of db.prepare('SELECT state,count(*) AS n FROM work_items GROUP BY state').all())counts[row.state]=row.n;
   const due=db.prepare("SELECT count(*) AS n FROM work_items WHERE state='pending' AND (last_error IS NULL OR last_error<>'LEASE_EXPIRED') AND attempts<? AND (next_attempt_at IS NULL OR next_attempt_at<=?)").get(retryPolicy.maxAttempts,t).n;
   return {counts,due,leases:LEASE,heartbeatMs:HEARTBEAT,retryPolicy};
  });
 }
 function deadLetters(){
  return tx(()=>db.prepare("SELECT store,work_id,attempts,last_error,updated_at FROM work_items WHERE state='dead' ORDER BY updated_at,store,work_id").all());
 }
 function events(limit=200){
  if(!integer(limit,1,1000))deny('INVALID_SCHEDULER_LIMIT');
  return tx(()=>db.prepare('SELECT seq,at,store,work_id,kind,detail,entry_hash,prev_hash FROM scheduler_events ORDER BY seq DESC LIMIT ?').all(limit).map(r=>({...r,detail:JSON.parse(r.detail)})));
 }
 // Recompute the whole event chain. Verification fails closed at the first
 // broken sequence number.
 function verify(){
  const rows=db.prepare('SELECT * FROM scheduler_events ORDER BY seq').all();
  let prev=GENESIS;
  for(const r of rows){
   if(sha(r.detail)!==r.payload_hash)return {valid:false,brokenAt:r.seq,reason:'PAYLOAD_HASH_MISMATCH',entries:rows.length};
   if(r.prev_hash!==prev)return {valid:false,brokenAt:r.seq,reason:'PREV_HASH_MISMATCH',entries:rows.length};
   const expected=sha(['scheduler-v1',r.seq,r.at,r.store,r.work_id,r.kind,r.payload_hash,r.prev_hash].join('\u0000'));
   if(expected!==r.entry_hash)return {valid:false,brokenAt:r.seq,reason:'ENTRY_HASH_MISMATCH',entries:rows.length};
   prev=r.entry_hash;
  }
  const head=db.prepare('SELECT head_hash FROM scheduler_meta WHERE id=1').get().head_hash;
  if(head!==prev)return {valid:false,brokenAt:rows.length+1,reason:'HEAD_HASH_MISMATCH',entries:rows.length};
  return {valid:true,brokenAt:null,reason:null,entries:rows.length,headHash:prev};
 }
 function close(){if(closed)return;db.close();closed=true;}
 return Object.freeze({register,claim,renew,release,settle,recoverExpired,reconciliationStatus,admissionTime,status,deadLetters,events,verify,close,adapters:()=>[...adapters.keys()],leaseMs:LEASE,heartbeatMs:HEARTBEAT});
}
