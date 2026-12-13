import {DatabaseSync} from 'node:sqlite';

const deny=code=>{throw Error(code);};
const APP_ID=1163152734;
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const bounded=(v,n)=>typeof v==='string'&&v.length<=n;
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const MICRO=1000000;

// A durable record of the missions an account has run in the preview.
//
// The preview executed a mission and then forgot it: the receipts were shown
// once and the next page load had nothing. That is a chat toy, not an
// operating system. This store keeps one row per executed mission, scoped to
// the account that ran it, so an account can see what it has actually done —
// the objective, whether it completed, how many tasks were verified, and what
// it cost — across sessions and restarts.
//
// It records facts and nothing else. A row is written only after the runtime
// has returned receipts, so a mission that never executed leaves no row; a
// mission whose receipts did not all verify is stored as `failed` with the
// count that did verify, not rounded up to a success. The cost is stored in
// integer micro-USD, the same unit the cost ledger uses, so a stored amount is
// exact and never a float that drifted.
//
// What this does not close: this is a local SQLite file on one machine with no
// independent trust anchor, so a writer with filesystem access can rewrite it;
// the history is per account and not a distributed or cross-device record; it
// stores the objective text the caller supplied and does not re-derive whether
// the work was correct; and it is a record of what this preview did, not a
// proof that a hosted deployment would do the same.
export function openPreviewMissionHistory({path,clock=Date.now,maxPerAccount=200}={}){
 if(typeof path!=='string'||!path.trim()||path.includes('\0'))deny('INVALID_HISTORY_PATH');
 if(typeof clock!=='function')deny('INVALID_HISTORY_CONFIG');
 if(!integer(maxPerAccount,1,10000))deny('INVALID_HISTORY_CONFIG');
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 const check=()=>{if(closed)deny('HISTORY_CLOSED');};
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;');
  db.exec('BEGIN IMMEDIATE');
  const app=db.prepare('PRAGMA application_id').get().application_id;
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if(app===0&&version===0){
   if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_DATABASE');
   db.exec("CREATE TABLE missions (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, tenant TEXT NOT NULL, mission_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('completed','failed')), task_count INTEGER NOT NULL CHECK(task_count>=0), verified_count INTEGER NOT NULL CHECK(verified_count>=0), cost_micro INTEGER NOT NULL CHECK(cost_micro>=0), tasks_json TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL) STRICT; CREATE INDEX history_scope ON missions(tenant,actor,id); PRAGMA application_id="+APP_ID+"; PRAGMA user_version=2;");
  }else if(app===APP_ID&&version===1){
   // A file written before missions carried their task graph. The graph is
   // added as an empty list for existing rows, so an old mission can be read
   // and shown but not replayed until it is run again; nothing is invented.
   db.exec("ALTER TABLE missions ADD COLUMN tasks_json TEXT NOT NULL DEFAULT '[]'; PRAGMA user_version=2;");
  }else if(app!==APP_ID||version!==2)deny('UNSUPPORTED_HISTORY_SCHEMA');
  if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('HISTORY_INTEGRITY_FAILED');
  db.exec('COMMIT');
 }catch(e){try{db.exec('ROLLBACK');}catch{}db.close();throw e;}
 function tx(fn){check();db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 // A row's task graph is only replayed if it parses back into a list. A row
 // whose column was damaged some other way reads as an empty graph, so it is
 // shown but not replayed rather than taking down the whole listing.
 function parseTasks(raw){
  try{
   const value=JSON.parse(raw);
   return Array.isArray(value)?value:[];
  }catch{return [];}
 }
 function rowToView(row){
  return {
   missionId:row.mission_id,
   objective:row.objective,
   status:row.status,
   taskCount:row.task_count,
   verifiedCount:row.verified_count,
   costMicro:row.cost_micro,
   tasks:parseTasks(row.tasks_json),
   at:row.at
  };
 }
 // Record one executed mission. The caller passes facts read from the runtime's
 // own result, never a claim the store is expected to trust blindly: the counts
 // are checked against each other so a row cannot say more tasks verified than
 // it ran.
 function record(scope, entry){
  check();
  if(!scopeOK(scope))deny('INVALID_HISTORY_SCOPE');
  const hasTasks=entry!==null&&typeof entry==='object'&&Object.hasOwn(entry,'tasks');
  const keys=hasTasks?['missionId','objective','status','taskCount','verifiedCount','costUsd','tasks']:['missionId','objective','status','taskCount','verifiedCount','costUsd'];
  if(!exact(entry,keys))deny('INVALID_HISTORY_ENTRY');
  if(typeof entry.missionId!=='string'||entry.missionId.length<1||entry.missionId.length>64||!/^[A-Za-z0-9_-]+$/.test(entry.missionId))deny('INVALID_HISTORY_ENTRY');
  if(!bounded(entry.objective,2000)||entry.objective.trim().length===0)deny('INVALID_HISTORY_ENTRY');
  if(entry.status!=='completed'&&entry.status!=='failed')deny('INVALID_HISTORY_ENTRY');
  if(!integer(entry.taskCount,0,64)||!integer(entry.verifiedCount,0,entry.taskCount))deny('INVALID_HISTORY_ENTRY');
  if(typeof entry.costUsd!=='number'||!Number.isFinite(entry.costUsd)||entry.costUsd<0||entry.costUsd>1000000)deny('INVALID_HISTORY_ENTRY');
  let tasks=[];
  if(hasTasks){
   if(!Array.isArray(entry.tasks)||entry.tasks.length!==entry.taskCount)deny('INVALID_HISTORY_ENTRY');
   for(const task of entry.tasks){
    if(task===null||typeof task!=='object'||typeof task.id!=='string'||typeof task.tool!=='string'||task.input===null||typeof task.input!=='object')deny('INVALID_HISTORY_ENTRY');
   }
   tasks=entry.tasks;
  }
  const tasksJson=JSON.stringify(tasks);
  if(Buffer.byteLength(tasksJson,'utf8')>262144)deny('INVALID_HISTORY_ENTRY');
  const costMicro=Math.round(entry.costUsd*MICRO);
  const at=clock();
  if(!integer(at,0,Number.MAX_SAFE_INTEGER))deny('INVALID_CLOCK');
  return tx(()=>{
   const prior=db.prepare('SELECT id FROM missions WHERE actor=? AND tenant=? AND mission_id=?').get(scope.actor,scope.tenant,entry.missionId);
   if(prior)return {recorded:false,missionId:entry.missionId};
   db.prepare('INSERT INTO missions(actor,tenant,mission_id,objective,status,task_count,verified_count,cost_micro,tasks_json,at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(scope.actor,scope.tenant,entry.missionId,entry.objective,entry.status,entry.taskCount,entry.verifiedCount,costMicro,tasksJson,at);
   // Keep the most recent `maxPerAccount` rows for this account, so a busy
   // account cannot grow the file without bound.
   db.prepare('DELETE FROM missions WHERE actor=? AND tenant=? AND id NOT IN (SELECT id FROM missions WHERE actor=? AND tenant=? ORDER BY id DESC LIMIT ?)').run(scope.actor,scope.tenant,scope.actor,scope.tenant,maxPerAccount);
   return {recorded:true,missionId:entry.missionId};
  });
 }
 function list(scope,limit=20){
  check();
  if(!scopeOK(scope))deny('INVALID_HISTORY_SCOPE');
  if(!integer(limit,1,100))deny('INVALID_HISTORY_LIMIT');
  return db.prepare('SELECT * FROM missions WHERE actor=? AND tenant=? ORDER BY id DESC LIMIT ?').all(scope.actor,scope.tenant,limit).map(rowToView);
 }
 // One stored mission, including its task graph, so it can be reviewed and
 // replayed. It is scoped to the account and never returns another's row.
 function get(scope, missionId){
  check();
  if(!scopeOK(scope))deny('INVALID_HISTORY_SCOPE');
  if(typeof missionId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(missionId))deny('INVALID_MISSION_ID');
  const row=db.prepare('SELECT * FROM missions WHERE actor=? AND tenant=? AND mission_id=?').get(scope.actor,scope.tenant,missionId);
  return row?rowToView(row):null;
 }
 function summary(scope){
  check();
  if(!scopeOK(scope))deny('INVALID_HISTORY_SCOPE');
  const row=db.prepare('SELECT count(*) AS total, COALESCE(SUM(CASE WHEN status=\'completed\' THEN 1 ELSE 0 END),0) AS completed, COALESCE(SUM(task_count),0) AS tasks, COALESCE(SUM(verified_count),0) AS verified, COALESCE(SUM(cost_micro),0) AS cost FROM missions WHERE actor=? AND tenant=?').get(scope.actor,scope.tenant);
  return {total:row.total,completed:row.completed,tasks:row.tasks,verified:row.verified,costMicro:row.cost};
 }
 function clear(scope){
  check();
  if(!scopeOK(scope))deny('INVALID_HISTORY_SCOPE');
  return tx(()=>db.prepare('DELETE FROM missions WHERE actor=? AND tenant=?').run(scope.actor,scope.tenant).changes);
 }
 function close(){if(closed)return;closed=true;db.close();}
 return Object.freeze({record,list,get,summary,clear,close});
}
