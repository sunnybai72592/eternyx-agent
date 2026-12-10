import {DatabaseSync} from 'node:sqlite';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';

const APP=1163152751;
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const MICRO=1000000;

// Independently enforced financial limits. Every charge is reserved before it is
// incurred and settled against a mission ceiling inside a single transaction.
// The ledger is outside model control, so a prompt cannot raise a limit or
// silence a spend. Amounts are integer micro-USD: no float rounding can
// produce a partial or negative charge.
export function openCostLedger(path,{clock=Date.now}={}){
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||typeof clock!=='function')deny('INVALID_LEDGER_CONFIG');
 try{if(!lstatSync(path).isFile())deny('INVALID_LEDGER_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 const open=()=>{if(closed)deny('LEDGER_CLOSED');};
 function tx(fn){open();db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_LEDGER_DATABASE');
    db.exec("CREATE TABLE ledger_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL) STRICT; INSERT INTO ledger_clock VALUES(1,0); CREATE TABLE missions (mission_id TEXT PRIMARY KEY, actor TEXT NOT NULL, tenant TEXT NOT NULL, ceiling_micro INTEGER NOT NULL CHECK(ceiling_micro>=0), reserved_micro INTEGER NOT NULL CHECK(reserved_micro>=0), settled_micro INTEGER NOT NULL CHECK(settled_micro>=0), state TEXT NOT NULL CHECK(state IN ('open','settled','cancelled')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(actor,tenant,mission_id)) STRICT; CREATE INDEX ledger_scope ON missions(tenant,actor,state); CREATE TABLE charges (id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT NOT NULL, actor TEXT NOT NULL, tenant TEXT NOT NULL, amount_micro INTEGER NOT NULL CHECK(amount_micro>0), kind TEXT NOT NULL CHECK(kind IN ('reserved','settled','released')), at INTEGER NOT NULL) STRICT; CREATE INDEX charge_mission ON charges(mission_id,id); PRAGMA application_id=1163152751; PRAGMA user_version=1;");
   }else if(app!==APP||version!==1)deny('UNSUPPORTED_LEDGER_SCHEMA');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('LEDGER_INTEGRITY_FAILED');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),prev=db.prepare('SELECT last_ms FROM ledger_clock WHERE id=1').get().last_ms;
  if(!integer(t,0,Number.MAX_SAFE_INTEGER)||t<prev)deny('INVALID_CLOCK');
  db.prepare('UPDATE ledger_clock SET last_ms=? WHERE id=?').run(t,1);return t;
 }
 // Ceiling is established once per mission and can never be raised later.
 function openMission(scope,missionId,ceilingMicro){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  if(typeof missionId!=='string'||missionId.length<1||missionId.length>64||!/^[A-Za-z0-9_-]+$/.test(missionId))deny('INVALID_MISSION_ID');
  if(!integer(ceilingMicro,0,Number.MAX_SAFE_INTEGER))deny('INVALID_COST_LIMIT');
  return tx(()=>{
   const t=now();
   const prior=db.prepare('SELECT * FROM missions WHERE actor=? AND tenant=? AND mission_id=?').get(scope.actor,scope.tenant,missionId);
   if(prior)return {missionId,ceilingMicro:prior.ceiling_micro,state:prior.state};
   db.prepare("INSERT INTO missions(mission_id,actor,tenant,ceiling_micro,reserved_micro,settled_micro,state,created_at,updated_at) VALUES(?,?,?,?,0,0,'open',?,?)").run(missionId,scope.actor,scope.tenant,ceilingMicro,t,t);
   return {missionId,ceilingMicro,state:'open'};
  });
 }
 function row(scope,missionId){
  return db.prepare('SELECT * FROM missions WHERE actor=? AND tenant=? AND mission_id=?').get(scope.actor,scope.tenant,missionId);
 }
 // Reserve funds. A reservation that would exceed the ceiling is denied in the
 // same transaction that would have created it, so no partial state survives.
 function reserve(scope,missionId,amountMicro){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  if(!integer(amountMicro,1,Number.MAX_SAFE_INTEGER))deny('INVALID_COST_AMOUNT');
  return tx(()=>{
   const t=now(),r=row(scope,missionId);
   if(!r)deny('MISSION_NOT_OPEN');
   if(r.state!=='open')deny('MISSION_NOT_OPEN');
   if(r.reserved_micro+r.settled_micro+amountMicro>r.ceiling_micro)deny('COST_LIMIT_EXCEEDED');
   db.prepare('UPDATE missions SET reserved_micro=reserved_micro+?,updated_at=? WHERE mission_id=? AND actor=? AND tenant=?').run(amountMicro,t,missionId,scope.actor,scope.tenant);
   db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'reserved',?)").run(missionId,scope.actor,scope.tenant,amountMicro,t);
    return {missionId,reservedMicro:amountMicro,remainingMicro:r.ceiling_micro-r.reserved_micro-r.settled_micro-amountMicro};
  });
 }
 // Settle a reservation at its actual cost. A settlement above the reserved
 // amount is refused rather than silently charged.
 function settle(scope,missionId,amountMicro){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  if(!integer(amountMicro,0,Number.MAX_SAFE_INTEGER))deny('INVALID_COST_AMOUNT');
  return tx(()=>{
   const t=now(),r=row(scope,missionId);
   if(!r)deny('MISSION_NOT_OPEN');
   if(r.state!=='open')deny('MISSION_NOT_OPEN');
   const reserved=r.reserved_micro;
   if(amountMicro>reserved)deny('SETTLEMENT_EXCEEDS_RESERVATION');
   if(r.settled_micro+amountMicro>r.ceiling_micro)deny('COST_LIMIT_EXCEEDED');
   db.prepare('UPDATE missions SET reserved_micro=reserved_micro-?,settled_micro=settled_micro+?,updated_at=? WHERE mission_id=? AND actor=? AND tenant=?').run(reserved,amountMicro,t,missionId,scope.actor,scope.tenant);
   db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'settled',?)").run(missionId,scope.actor,scope.tenant,amountMicro,t);
   return {missionId,settledMicro:amountMicro,reservedMicro:0};
  });
 }
  // Spend money that was already committed for this mission. The charge can
  // never exceed the committed amount, so the ledger cannot be used to spend
  // money that was never reserved. A mission is accounted as one pool: the
  // reservation it holds belongs to the mission, not to an individual caller,
  // because a mission is owned by exactly one actor and one tenant.
  function charge(scope,missionId,amountMicro){
   if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
   if(!integer(amountMicro,0,Number.MAX_SAFE_INTEGER))deny('INVALID_COST_AMOUNT');
   return tx(()=>{
    const t=now(),r=row(scope,missionId);
    if(!r)deny('MISSION_NOT_OPEN');
    if(r.state!=='open')deny('MISSION_NOT_OPEN');
    if(amountMicro>r.reserved_micro)deny('SETTLEMENT_EXCEEDS_RESERVATION');
    if(r.settled_micro+amountMicro>r.ceiling_micro)deny('COST_LIMIT_EXCEEDED');
    db.prepare('UPDATE missions SET reserved_micro=reserved_micro-?,settled_micro=settled_micro+?,updated_at=? WHERE mission_id=? AND actor=? AND tenant=?').run(amountMicro,amountMicro,t,missionId,scope.actor,scope.tenant);
    if(amountMicro>0)db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'settled',?)").run(missionId,scope.actor,scope.tenant,amountMicro,t);
    return {missionId,chargedMicro:amountMicro,remainingMicro:r.reserved_micro-amountMicro};
   });
  }
  // Close a mission: settle the actual cost and return the unused part of the
  // reservation. The returned amount is recorded, so the money trail always
  // accounts for the whole reservation.
  function closeMission(scope,missionId,amountMicro){
   if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
   if(!integer(amountMicro,0,Number.MAX_SAFE_INTEGER))deny('INVALID_COST_AMOUNT');
   return tx(()=>{
    const t=now(),r=row(scope,missionId);
    if(!r)deny('MISSION_NOT_OPEN');
    if(r.state!=='open')deny('MISSION_NOT_OPEN');
    const reserved=r.reserved_micro;
    if(amountMicro>reserved)deny('SETTLEMENT_EXCEEDS_RESERVATION');
    if(r.settled_micro+amountMicro>r.ceiling_micro)deny('COST_LIMIT_EXCEEDED');
    const remainder=reserved-amountMicro;
    db.prepare("UPDATE missions SET reserved_micro=0,settled_micro=settled_micro+?,state='settled',updated_at=? WHERE mission_id=? AND actor=? AND tenant=?").run(amountMicro,t,missionId,scope.actor,scope.tenant);
    if(amountMicro>0)db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'settled',?)").run(missionId,scope.actor,scope.tenant,amountMicro,t);
    if(remainder>0)db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'released',?)").run(missionId,scope.actor,scope.tenant,remainder,t);
    return {missionId,settledMicro:amountMicro,releasedMicro:remainder,state:'settled'};
   });
  }
  // Release an unused reservation without spending it.
 function release(scope,missionId){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  return tx(()=>{
   const t=now(),r=row(scope,missionId);
   if(!r)deny('MISSION_NOT_OPEN');
   if(r.state!=='open')deny('MISSION_NOT_OPEN');
   db.prepare("UPDATE missions SET state='cancelled',reserved_micro=0,updated_at=? WHERE mission_id=? AND actor=? AND tenant=?").run(t,missionId,scope.actor,scope.tenant);
   db.prepare("INSERT INTO charges(mission_id,actor,tenant,amount_micro,kind,at) VALUES(?,?,?,?,'released',?)").run(missionId,scope.actor,scope.tenant,Math.max(r.reserved_micro,1),t);
   return {missionId,releasedMicro:r.reserved_micro,state:'cancelled'};
  });
 }
 function state(scope,missionId){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  const r=row(scope,missionId);
  if(!r)return null;
  return {missionId:r.mission_id,ceilingMicro:r.ceiling_micro,reservedMicro:r.reserved_micro,settledMicro:r.settled_micro,spentMicro:r.settled_micro,state:r.state};
 }
 function charges(scope,missionId){
  if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
  return db.prepare('SELECT * FROM charges WHERE actor=? AND tenant=? AND mission_id=? ORDER BY id').all(scope.actor,scope.tenant,missionId).map(c=>({amountMicro:c.amount_micro,kind:c.kind,at:c.at}));
 }
  function totals(scope){
   if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
   const r=db.prepare('SELECT coalesce(sum(settled_micro),0) AS spent, coalesce(sum(reserved_micro),0) AS reserved, count(*) AS n FROM missions WHERE actor=? AND tenant=?').get(scope.actor,scope.tenant);
   return {spentMicro:r.spent,reservedMicro:r.reserved,missions:r.n};
  }
  // Every mission in the scope, with its own ceiling beside what it spent.
  //
  // The ledger enforces a mission's ceiling when the money is reserved and
  // when it is settled, so a mission that is over its ceiling should not
  // exist. Reading the ceiling beside the spend is what lets an operator
  // check that claim instead of taking it on trust, and it is what the
  // telemetry reports when it measures the budget objective.
  function missions(scope){
   if(!scopeOK(scope))deny('INVALID_LEDGER_SCOPE');
   return db.prepare('SELECT mission_id,ceiling_micro,reserved_micro,settled_micro,state FROM missions WHERE actor=? AND tenant=? ORDER BY created_at,mission_id').all(scope.actor,scope.tenant)
    .map(r=>({missionId:r.mission_id,ceilingMicro:r.ceiling_micro,reservedMicro:r.reserved_micro,settledMicro:r.settled_micro,spentMicro:r.settled_micro,state:r.state,withinCeiling:r.reserved_micro+r.settled_micro<=r.ceiling_micro}));
  }
  function close(){if(closed)return;db.close();closed=true;}
   return Object.freeze({openMission,reserve,settle,charge,closeMission,release,state,charges,totals,missions,close});
}
export {MICRO};
