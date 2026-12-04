import {DatabaseSync} from 'node:sqlite';
import {constants,openSync,closeSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,dirname,join,sep} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createArtifactRuntime} from './artifact-runtime.mjs';
import {createLocalFileRuntime} from './local-file-runtime.mjs';
const APP=1163152743,TTL=300000;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const name=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.(txt|md|json|csv)$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const integer=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const states=['awaiting_review','claimed','completed','failed','uncertain','cancelled','expired','revoked'];
function privateDir(path){
 const s=lstatSync(path,{bigint:true});
 if(!s.isDirectory()||s.uid!==BigInt(process.getuid())||(s.mode&0o077n)!==0n||realpathSync(path)!==path)deny('LEDGER_DIRECTORY_DENIED');
 return [String(s.dev),String(s.ino)];
}
function absent(path){try{lstatSync(path);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}}
function expectedReceipt(m,reviewHash){
 const b={schema:'eternyx-artifact-receipt-v1',reviewHash,file:m.file,bytes:m.bytes,sha256:m.sha256,operation:'created',overwritten:false,networkUsed:false};
 return {...b,resultHash:hash(b)};
}
// Trusted local operator; SQLite claim and filesystem publication are separate
// commits. A claim is NEVER automatically replayed, even after a crash.
export function openArtifactLedger(path,{mode='locked',root,scope,allowedFiles=[],clock=Date.now}={}){
 if(mode!=='local-rehearsal')deny('ARTIFACT_LEDGER_LOCKED');
 if(typeof process.getuid!=='function'||typeof constants.O_NOFOLLOW!=='number')deny('LEDGER_PLATFORM_UNSUPPORTED');
 if(typeof path!=='string'||!path||typeof root!=='string'||!root||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(allowedFiles)||allowedFiles.length<1||allowedFiles.length>16||!allowedFiles.every(name)||new Set(allowedFiles).size!==allowedFiles.length||typeof clock!=='function')deny('LEDGER_INVALID_CONFIG');
 const dir=resolve(root),dbpath=resolve(path),owner={actor:scope.actor,tenant:scope.tenant},files=[...allowedFiles].sort();
 if(dbpath===dir||dbpath.startsWith(dir+sep))deny('LEDGER_DATABASE_IN_OUTPUT');
 const anchor=privateDir(dir);privateDir(dirname(dbpath));
 if(absent(dbpath)){const fd=openSync(dbpath,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);closeSync(fd);}
 const st=lstatSync(dbpath,{bigint:true});
 if(!st.isFile()||st.nlink!==1n||st.uid!==BigInt(process.getuid())||(st.mode&0o077n)!==0n)deny('LEDGER_DATABASE_DENIED');
 const config=JSON.stringify({owner,dir,anchor,files});
 const db=new DatabaseSync(dbpath,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function tx(fn){if(closed)deny('LEDGER_CLOSED');db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,v=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&v===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('LEDGER_FOREIGN_DB');
    db.exec("CREATE TABLE ledger_meta(id INTEGER PRIMARY KEY CHECK(id=1),config TEXT NOT NULL,last_ms INTEGER NOT NULL) STRICT; CREATE TABLE artifact_revoked(file TEXT PRIMARY KEY) STRICT; CREATE TABLE artifact_runs(id TEXT PRIMARY KEY,event_id TEXT NOT NULL UNIQUE,file TEXT NOT NULL,manifest TEXT NOT NULL,review_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('awaiting_review','claimed','completed','failed','uncertain','cancelled','expired','revoked')),result TEXT,error TEXT) STRICT; PRAGMA application_id=1163152743; PRAGMA user_version=1;");
    db.prepare('INSERT INTO ledger_meta VALUES(1,?,0)').run(config);
   }else if(app!==APP||v!==1)deny('LEDGER_FOREIGN_DB');
   if(db.prepare('SELECT config FROM ledger_meta WHERE id=1').get()?.config!==config)deny('LEDGER_SCOPE_OR_ROOT_DENIED');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('LEDGER_INTEGRITY');
  });
 }catch(e){db.close();throw e;}
 function rootCheck(){if(!isDeepStrictEqual(privateDir(dir),anchor))deny('LEDGER_ROOT_CHANGED');}
 function now(){const t=clock(),old=db.prepare('SELECT last_ms FROM ledger_meta WHERE id=1').get().last_ms;if(!integer(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<old)deny('LEDGER_INVALID_CLOCK');db.prepare('UPDATE ledger_meta SET last_ms=? WHERE id=1').run(t);return t;}
 function refresh(t){db.prepare("UPDATE artifact_runs SET state='expired' WHERE state='awaiting_review' AND expires_at<=?").run(t);}
 function revoked(file){return !!db.prepare('SELECT file FROM artifact_revoked WHERE file=?').get(file);}
 function manifest(req){
  if(!exact(req,['eventId','file','content'])||!label(req.eventId)||!files.includes(req.file)||typeof req.content!=='string'||req.content.length>65536||!req.content.isWellFormed()||req.content.includes('\0')||Buffer.byteLength(req.content)>65536)deny('LEDGER_INVALID_REQUEST');
  return {schema:'eternyx-artifact-review-v1',scope:owner,eventId:req.eventId,file:req.file,operation:'create-only',content:req.content,bytes:Buffer.byteLength(req.content),sha256:sha(req.content)};
 }
 function row(id){if(typeof id!=='string'||id.length!==36)deny('LEDGER_RUN_DENIED');const r=db.prepare('SELECT * FROM artifact_runs WHERE id=?').get(id);if(!r)deny('LEDGER_RUN_DENIED');return r;}
 function evidence(r,t){
  let m,result;try{m=JSON.parse(r.manifest);result=r.result===null?null:JSON.parse(r.result);}catch{deny('LEDGER_INTEGRITY');}
  if(!m||!isDeepStrictEqual(m,manifest({eventId:m.eventId,file:m.file,content:m.content}))||m.eventId!==r.event_id||m.file!==r.file||hash(m)!==r.review_hash||!states.includes(r.state)||!integer(r.created_at,0,Number.MAX_SAFE_INTEGER-TTL)||r.created_at>t||r.expires_at!==r.created_at+TTL||(r.state==='completed')!==(result!==null)||(result!==null&&!isDeepStrictEqual(result,expectedReceipt(m,r.review_hash)))||(r.state==='awaiting_review'&&revoked(r.file)))deny('LEDGER_INTEGRITY');
  return {id:r.id,manifest:m,reviewHash:r.review_hash,state:r.state,createdAt:r.created_at,expiresAt:r.expires_at,result,error:r.error};
 }
 function prepare(req){
  const m=manifest(req),reviewHash=hash(m);
  return tx(()=>{
   const t=now();refresh(t);
   const old=db.prepare('SELECT * FROM artifact_runs WHERE event_id=?').get(m.eventId);
   if(old){if(old.review_hash!==reviewHash)deny('LEDGER_EVENT_CONFLICT');return evidence(old,t);}
   if(revoked(m.file))deny('LEDGER_RESOURCE_REVOKED');
   if(db.prepare('SELECT count(*) AS n FROM artifact_runs').get().n>=32)deny('LEDGER_CAPACITY');
   rootCheck();if(!absent(join(dir,m.file)))deny('ARTIFACT_EXISTS');
   const id=randomUUID();db.prepare("INSERT INTO artifact_runs VALUES(?,?,?,?,?,?,?,'awaiting_review',NULL,NULL)").run(id,m.eventId,m.file,JSON.stringify(m),reviewHash,t,t+TTL);return evidence(row(id),t);
  });
 }
 function inspect(id){return tx(()=>{const t=now();refresh(t);return evidence(row(id),t);});}
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('LEDGER_INVALID_APPROVAL');
  const claim=tx(()=>{
   const t=now();refresh(t);const r=evidence(row(req.id),t);
   if(r.state!=='awaiting_review')return {deny:'LEDGER_RUN_INACTIVE'};
   if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)return {deny:'LEDGER_APPROVAL_REQUIRED'};
   db.prepare("UPDATE artifact_runs SET state='claimed' WHERE id=?").run(r.id);
   return {record:evidence(row(r.id),t),time:t};
  });
  if(claim.deny)deny(claim.deny);
  const r=claim.record,m=r.manifest;
  let state='uncertain',result=null,error='LEDGER_PUBLICATION_UNCERTAIN',runtime;
  try{
   rootCheck();let observed=claim.time;
   const deadlineClock=()=>{const t=clock();if(!integer(t,observed,r.expiresAt-1))deny('LEDGER_DEADLINE');observed=t;return t;};
   runtime=createArtifactRuntime({mode:'local-rehearsal',root:dir,scope:owner,allowedFiles:[m.file],clock:deadlineClock});
   const candidate=runtime.prepare({eventId:m.eventId,file:m.file,content:m.content});
   if(candidate.reviewHash!==r.reviewHash||!isDeepStrictEqual(candidate.manifest,m))deny('LEDGER_REVIEW_MISMATCH');
   const done=runtime.execute({id:candidate.id,reviewHash:candidate.reviewHash,confirmation:'APPROVE '+candidate.reviewHash});
   if(done.state==='completed'&&runtime.verifyReceipt(done.id,done.result)&&isDeepStrictEqual(done.result,expectedReceipt(m,r.reviewHash))){state='completed';result=done.result;error=null;}
   else if(done.state==='failed'){state='failed';error=done.error;}
  }catch{/* Claim remains consumed; never infer that a failed callback made no change. */}
  finally{runtime?.close();}
  return tx(()=>{const t=now(),current=evidence(row(r.id),t);if(current.state!=='claimed')deny('LEDGER_CLAIM_LOST');db.prepare('UPDATE artifact_runs SET state=?,result=?,error=? WHERE id=?').run(state,result===null?null:JSON.stringify(result),error,r.id);return evidence(row(r.id),t);});
 }
 function cancel(id){return tx(()=>{const t=now();refresh(t);const r=evidence(row(id),t);if(r.state!=='awaiting_review')deny('LEDGER_RUN_INACTIVE');db.prepare("UPDATE artifact_runs SET state='cancelled' WHERE id=?").run(id);return evidence(row(id),t);});}
 function revoke(file){if(!files.includes(file))deny('LEDGER_RESOURCE_DENIED');return tx(()=>{const t=now();refresh(t);db.prepare('INSERT OR IGNORE INTO artifact_revoked VALUES(?)').run(file);db.prepare("UPDATE artifact_runs SET state='revoked' WHERE file=? AND state='awaiting_review'").run(file);return true;});}
 function observe(id,consent){
  if(consent!=='OBSERVE_WITHOUT_RETRY')deny('LEDGER_OBSERVATION_CONSENT');
  const r=inspect(id);
  if(!['claimed','uncertain','completed','failed'].includes(r.state))deny('LEDGER_OBSERVATION_INACTIVE');
  let observation='unreadable',reader;
  try{
   rootCheck();
   if(absent(join(dir,r.manifest.file)))observation='absent';
   else{
    reader=createLocalFileRuntime({mode:'local-rehearsal',root:dir,scope:owner,allowedFiles:[r.manifest.file]});
    const v=reader.prepare({eventId:'observation',file:r.manifest.file}).manifest;
    observation=v.sha256===r.manifest.sha256&&v.bytes===r.manifest.bytes?'matching-bytes':'different-bytes';
   }
  }catch{}finally{reader?.close();}
  return {id:r.id,ledgerState:r.state,observation,provesPublication:false,retried:false};
 }
 function verifyReceipt(id,receipt){const r=inspect(id);return r.state==='completed'&&isDeepStrictEqual(receipt,r.result);}
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({prepare,execute,inspect,cancel,revoke,observe,verifyReceipt,close});
}
