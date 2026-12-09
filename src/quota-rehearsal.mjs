// Phase 03C1: offline, disposable SQLite quota rehearsal. No network or live
// monetary settlement. A single trusted local store is NOT a hosted global gate.
import {DatabaseSync} from 'node:sqlite';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {buildMockRequest,parseMockResponse} from './openrouter-mock-transport.mjs';

export const LIMITS=Object.freeze({day:40,minute:10,concurrent:1,spendMicroUsd:0});
const APP=1163153713, DAY=86400000, MINUTE=60000;
const deny=code=>{throw Error(code)};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=s=>exact(s,['product','tenant','actor'])&&['agent','universe'].includes(s.product)&&label(s.tenant)&&label(s.actor);
const mockInput=id=>({mode:'mock-only',requestId:id,modelAlias:'muse-ember',fixtureId:'synthetic-greeting-v1'});

export function openQuotaRehearsal(path,options){
 if(!exact(options,['mode','clock'])||options.mode!=='offline-rehearsal'||typeof options.clock!=='function'||typeof path!=='string'||!isAbsolute(path)||path.includes('\0'))deny('QUOTA_CONFIG_DENIED');
 try{if(!lstatSync(path).isFile())deny('QUOTA_PATH_DENIED')}catch(e){if(e.code!=='ENOENT')throw e}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function tx(fn){
  if(closed)deny('QUOTA_CLOSED');
  db.exec('BEGIN IMMEDIATE');
  try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}
 }
 try{
  db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('QUOTA_FOREIGN_DATABASE');
    db.exec('CREATE TABLE quota_clock(id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL) STRICT; INSERT INTO quota_clock VALUES(1,0);');
    db.exec("CREATE TABLE attempts(request_id TEXT PRIMARY KEY, product TEXT NOT NULL CHECK(product IN ('agent','universe')), tenant TEXT NOT NULL, actor TEXT NOT NULL, reserved_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','settled','uncertain','reconciled')), cost_micro INTEGER CHECK(cost_micro=0), CHECK((state IN ('reserved','uncertain') AND cost_micro IS NULL) OR (state IN ('settled','reconciled') AND cost_micro IS NOT NULL))) STRICT; CREATE INDEX attempts_time ON attempts(reserved_at); CREATE INDEX attempts_state ON attempts(state);");
    db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES attempts(request_id), kind TEXT NOT NULL CHECK(kind IN ('reserved','settled','uncertain','reconciled')), at INTEGER NOT NULL, reason TEXT NOT NULL) STRICT; CREATE INDEX events_request ON events(request_id,id); PRAGMA application_id=1163153713; PRAGMA user_version=1;");
   }else if(app!==APP||version!==1)deny('QUOTA_SCHEMA_DENIED');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('QUOTA_INTEGRITY_FAILED');
  });
 }catch(e){db.close();throw e}
 function now(){
  const t=options.clock(),last=db.prepare('SELECT last_ms FROM quota_clock WHERE id=1').get().last_ms;
  if(!Number.isSafeInteger(t)||t<0||t<last)deny('QUOTA_CLOCK_DENIED');
  db.prepare('UPDATE quota_clock SET last_ms=? WHERE id=1').run(t);return t;
 }
 function scopeCheck(scope,id){if(!scopeOK(scope)||!label(id))deny('QUOTA_SCOPE_DENIED')}
 function owned(scope,id){return db.prepare('SELECT * FROM attempts WHERE request_id=? AND product=? AND tenant=? AND actor=?').get(id,scope.product,scope.tenant,scope.actor)}
 function counts(t){
  return {day:db.prepare('SELECT count(*) AS n FROM attempts WHERE reserved_at>?').get(t-DAY).n,minute:db.prepare('SELECT count(*) AS n FROM attempts WHERE reserved_at>?').get(t-MINUTE).n,active:db.prepare("SELECT count(*) AS n FROM attempts WHERE state='reserved'").get().n,uncertain:db.prepare("SELECT count(*) AS n FROM attempts WHERE state='uncertain'").get().n};
 }
 function event(id,kind,t,reason){db.prepare('INSERT INTO events(request_id,kind,at,reason) VALUES(?,?,?,?)').run(id,kind,t,reason)}
 function receipt(r){return {mode:'offline-rehearsal',requestId:r.request_id,state:r.state,reservedAt:r.reserved_at,costMicroUsd:r.cost_micro,externalDispatch:false,retryAllowed:false}}
 function reserve(scope,input){
  if(!exact(input,['requestId','maxCostMicroUsd'])||input.maxCostMicroUsd!==0)deny('QUOTA_ZERO_SPEND_ONLY');
  const id=input.requestId;scopeCheck(scope,id);buildMockRequest(mockInput(id));
  return tx(()=>{
   const t=now();
   if(db.prepare('SELECT 1 FROM attempts WHERE request_id=?').get(id))deny('QUOTA_DUPLICATE_REQUEST');
   const n=counts(t);
   if(n.uncertain)deny('QUOTA_RECONCILIATION_REQUIRED');
   if(n.active>=LIMITS.concurrent)deny('QUOTA_CONCURRENCY_LIMIT');
   if(n.day>=LIMITS.day)deny('QUOTA_DAY_LIMIT');
   if(n.minute>=LIMITS.minute)deny('QUOTA_MINUTE_LIMIT');
   db.prepare("INSERT INTO attempts VALUES(?,?,?,?,?,'reserved',NULL)").run(id,scope.product,scope.tenant,scope.actor,t);
   event(id,'reserved',t,'synthetic-attempt');
   return receipt(owned(scope,id));
  });
 }
 // Derive outcome from the existing mock parser, not caller-supplied cost.
 function finish(scope,id,envelope){
  scopeCheck(scope,id);
  return tx(()=>{
   const t=now(),r=owned(scope,id);
   if(!r||r.state!=='reserved')deny('QUOTA_NOT_RESERVED');
   const result=parseMockResponse(mockInput(id),envelope);
   const ok=result.status==='complete'&&result.usage.source==='synthetic'&&result.usage.costCredits===0;
   const state=ok?'settled':'uncertain';
   db.prepare('UPDATE attempts SET state=?,cost_micro=? WHERE request_id=?').run(state,ok?0:null,id);
   event(id,state,t,ok?'synthetic-zero':result.error?.code??'usage-unverified');
   return receipt(owned(scope,id));
  });
 }
 // Explicit operator recovery only, never automatic expiry or quota refund.
 function recoverInterrupted(){
  return tx(()=>{
   const t=now(),rows=db.prepare("SELECT request_id FROM attempts WHERE state='reserved'").all();
   for(const {request_id:id} of rows){
    db.prepare("UPDATE attempts SET state='uncertain' WHERE request_id=?").run(id);
    event(id,'uncertain',t,'interrupted-rehearsal');
   }
   return {recovered:rows.length,externalDispatch:false};
  });
 }
 // This resolution exists solely because this module cannot dispatch. A live
 // ledger must require independent provider billing evidence, not this label.
 function reconcileSynthetic(scope,id,evidence){
  scopeCheck(scope,id);
  if(!exact(evidence,['resolution','evidenceId'])||evidence.resolution!=='synthetic-no-dispatch'||!label(evidence.evidenceId))deny('QUOTA_RECONCILIATION_DENIED');
  return tx(()=>{
   const t=now(),r=owned(scope,id);
   if(!r||r.state!=='uncertain')deny('QUOTA_NOT_UNCERTAIN');
   db.prepare("UPDATE attempts SET state='reconciled',cost_micro=0 WHERE request_id=?").run(id);
   event(id,'reconciled',t,'synthetic-no-dispatch:'+evidence.evidenceId);
   return receipt(owned(scope,id));
  });
 }
 function status(){return tx(()=>({mode:'offline-rehearsal',...counts(now()),limits:LIMITS,externalDispatch:false}))}
 function inspect(scope,id){scopeCheck(scope,id);return tx(()=>{const r=owned(scope,id);return r?receipt(r):null})}
 function history(scope,id){scopeCheck(scope,id);return tx(()=>owned(scope,id)?db.prepare('SELECT kind,at,reason FROM events WHERE request_id=? ORDER BY id').all(id).map(r=>({...r})):[])}
 function close(){if(!closed){db.close();closed=true}}
 return Object.freeze({reserve,finish,recoverInterrupted,reconcileSynthetic,status,inspect,history,close});
}
