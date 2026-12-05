import {DatabaseSync} from 'node:sqlite';
import {isAbsolute} from 'node:path';
import {lstatSync} from 'node:fs';
import {createHash,createHmac,timingSafeEqual,randomUUID} from 'node:crypto';

const APP=1163152753;
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const event=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9._-]{0,63}$/.test(v);
const payload=v=>v!==undefined&&(v===null||typeof v==='object')&&JSON.stringify(v).length<=65536;
const sha=v=>createHash('sha256').update(v).digest('hex');
const GENESIS='0'.repeat(64);
const KEY_MIN=32;

// Tamper-evident audit chain. Entries are append-only, hash-chained and signed
// with a key that never leaves this process. The database itself refuses
// UPDATE and DELETE, so a compromised process cannot rewrite history through
// the normal storage path. Every entry commits to its predecessor, which means
// any insertion, deletion or edit breaks the chain at a detectable point.
//
// The chain proves integrity and attribution. It does not by itself prove who
// performed an action: that comes from a verified principal, never from a
// caller-supplied actor label.
export function openAuditChain(path,{key,clock=Date.now,secret}={}){
 if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||typeof clock!=='function')deny('INVALID_AUDIT_CONFIG');
 const signingKey=Buffer.isBuffer(key)&&key.length>=KEY_MIN?key:null;
 if(!signingKey)deny('INVALID_AUDIT_KEY');
 try{if(!lstatSync(path).isFile())deny('INVALID_AUDIT_PATH');}catch(e){if(e.code!=='ENOENT')throw e;}
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 const open=()=>{if(closed)deny('AUDIT_CLOSED');};
 function tx(fn){open();db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  tx(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id,version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_AUDIT_DATABASE');
    db.exec("CREATE TABLE audit_meta(id INTEGER PRIMARY KEY CHECK(id=1),last_ms INTEGER NOT NULL,head_hash TEXT NOT NULL) STRICT; INSERT INTO audit_meta VALUES(1,0,'"+GENESIS+"'); CREATE TABLE audit_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, tenant TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, signature TEXT NOT NULL) STRICT; CREATE INDEX audit_scope ON audit_entries(tenant,actor,seq); CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_entries BEGIN SELECT RAISE(ABORT,'AUDIT_APPEND_ONLY'); END; CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_entries BEGIN SELECT RAISE(ABORT,'AUDIT_APPEND_ONLY'); END; PRAGMA application_id=1163152753; PRAGMA user_version=1;");
   }else if(app!==APP||version!==1)deny('UNSUPPORTED_AUDIT_SCHEMA');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('AUDIT_INTEGRITY_FAILED');
  });
 }catch(e){db.close();throw e;}
 function now(){
  const t=clock(),prev=db.prepare('SELECT last_ms FROM audit_meta WHERE id=1').get().last_ms;
  if(!integer(t,0,Number.MAX_SAFE_INTEGER)||t<prev)deny('INVALID_CLOCK');
  db.prepare('UPDATE audit_meta SET last_ms=? WHERE id=1').run(t);return t;
 }
 // The committed digest covers the sequence, time, scope, event and payload of
 // the entry together with the digest of its predecessor.
 function digest(seq,at,scope,evt,payloadHash,prevHash){
  return sha(['audit-v1',seq,at,scope.actor,scope.tenant,evt,payloadHash,prevHash].join('\u0000'));
 }
 function sign(entryHash){
  return createHmac('sha256',signingKey).update(entryHash).digest('hex');
 }
 function append(scope,evt,data={}){
  if(!scopeOK(scope))deny('INVALID_AUDIT_SCOPE');
  if(!event(evt))deny('INVALID_AUDIT_EVENT');
  if(!payload(data))deny('INVALID_AUDIT_PAYLOAD');
  return tx(()=>{
   const t=now();
   const meta=db.prepare('SELECT head_hash FROM audit_meta WHERE id=1').get();
   const seq=(db.prepare('SELECT coalesce(max(seq),0) AS s FROM audit_entries').get().s)+1;
   const serialized=JSON.stringify(data===undefined?null:data);
   const payloadHash=sha(serialized);
   const entryHash=digest(seq,t,scope,evt,payloadHash,meta.head_hash);
   const signature=sign(entryHash);
   db.prepare('INSERT INTO audit_entries(seq,at,actor,tenant,event,payload,payload_hash,prev_hash,entry_hash,signature) VALUES(?,?,?,?,?,?,?,?,?,?)').run(seq,t,scope.actor,scope.tenant,evt,serialized,payloadHash,meta.head_hash,entryHash,signature);
   db.prepare('UPDATE audit_meta SET head_hash=? WHERE id=1').run(entryHash);
   return Object.freeze({seq,at:t,event:evt,entryHash,prevHash:meta.head_hash,signature});
  });
 }
 function allRows(){return db.prepare('SELECT * FROM audit_entries ORDER BY seq').all();}
 // Recompute the whole chain. Verification fails closed: any mismatch in
 // payload, predecessor, digest or signature is reported with the exact
 // sequence number where the chain broke.
 function verify(){
  open();
  const rows=allRows();
  let prevHash=GENESIS;
  for(const r of rows){
   const payloadHash=sha(r.payload);
   if(r.payload_hash!==payloadHash)return Object.freeze({valid:false,brokenAt:r.seq,reason:'PAYLOAD_HASH_MISMATCH',entries:rows.length});
   if(r.prev_hash!==prevHash)return Object.freeze({valid:false,brokenAt:r.seq,reason:'PREV_HASH_MISMATCH',entries:rows.length});
   const expected=digest(r.seq,r.at,{actor:r.actor,tenant:r.tenant},r.event,payloadHash,r.prev_hash);
   if(r.entry_hash!==expected)return Object.freeze({valid:false,brokenAt:r.seq,reason:'ENTRY_HASH_MISMATCH',entries:rows.length});
   const provided=Buffer.from(r.signature,'hex');
   const expectedSig=Buffer.from(sign(expected),'hex');
   if(provided.length!==expectedSig.length||!timingSafeEqual(provided,expectedSig))return Object.freeze({valid:false,brokenAt:r.seq,reason:'SIGNATURE_INVALID',entries:rows.length});
   prevHash=r.entry_hash;
  }
  const head=db.prepare('SELECT head_hash FROM audit_meta WHERE id=1').get().head_hash;
  if(head!==prevHash)return Object.freeze({valid:false,brokenAt:rows.length+1,reason:'HEAD_HASH_MISMATCH',entries:rows.length});
  return Object.freeze({valid:true,brokenAt:null,reason:null,entries:rows.length,headHash:prevHash});
 }
 function entries(scope,limit=200){
  if(!scopeOK(scope))deny('INVALID_AUDIT_SCOPE');
  if(!integer(limit,1,1000))deny('INVALID_AUDIT_LIMIT');
  return db.prepare('SELECT seq,at,event,payload,entry_hash,prev_hash FROM audit_entries WHERE actor=? AND tenant=? ORDER BY seq DESC LIMIT ?').all(scope.actor,scope.tenant,limit).map(r=>({seq:r.seq,at:r.at,event:r.event,payload:JSON.parse(r.payload),entryHash:r.entry_hash,prevHash:r.prev_hash}));
 }
 function head(){open();return db.prepare('SELECT head_hash FROM audit_meta WHERE id=1').get().head_hash;}
 function close(){if(closed)return;db.close();closed=true;}
 return Object.freeze({append,verify,entries,head,close});
}
export {GENESIS as AUDIT_GENESIS_HASH};
