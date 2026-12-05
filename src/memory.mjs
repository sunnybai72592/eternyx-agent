import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const APP_ID=1163152728;
const MAX_SCOPE=128,MAX_TOTAL=512,MAX_BYTES=2*1024*1024;
const kinds=Object.freeze(['note','preference','knowledge','procedure','project']);
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const idOk=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const text=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v,'utf8')<=max;
export const MEMORY_RESTORE_CONSENT='RESTORE_EMPTY_LOCAL_SCOPE';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const clean=r=>r?{id:r.id,kind:r.kind,title:r.title,body:r.body,revision:r.revision,createdAt:r.created_at,updatedAt:r.updated_at}:null;
function checkEntry(v){
 if(!exact(v,['kind','title','body'])||!kinds.includes(v.kind)||!text(v.title,160)||!text(v.body,4096))deny('INVALID_MEMORY');
 return Buffer.byteLength(v.title,'utf8')+Buffer.byteLength(v.body,'utf8');
}
// Encrypted portable backup, not database encryption. Keys are supplied by a
// trusted local operator and never stored. Context binds each backup to its scope.
const BACKUP_MAX=4*1024*1024;
const backupSchema='eternyx-memory-backup-v1';
function backupKey(key){if(!Buffer.isBuffer(key)||key.length!==32)deny('INVALID_BACKUP_KEY');}
function backupAAD(tenant,actor){return Buffer.from(JSON.stringify([backupSchema,tenant,actor]));}
function decodeBackupField(value,max,exactBytes){
 if(typeof value!=='string'||value.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]+$/.test(value))deny('INVALID_MEMORY_BACKUP');
 const b=Buffer.from(value,'base64url');
 if(b.length>max||(exactBytes!==undefined&&b.length!==exactBytes)||b.toString('base64url')!==value)deny('INVALID_MEMORY_BACKUP');
 return b;
}
function sealBackup(data,key,tenant,actor){
 backupKey(key);
 const plain=Buffer.from(JSON.stringify(data));
 try{
  if(plain.length>BACKUP_MAX)deny('MEMORY_BACKUP_TOO_LARGE');
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  cipher.setAAD(backupAAD(tenant,actor));
  const ciphertext=Buffer.concat([cipher.update(plain),cipher.final()]);
  return {schema:backupSchema,nonce:nonce.toString('base64url'),ciphertext:ciphertext.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')};
 }finally{plain.fill(0);}
}
function unsealBackup(packet,key,tenant,actor){
 backupKey(key);
 if(!exact(packet,['schema','nonce','ciphertext','tag'])||packet.schema!==backupSchema)deny('INVALID_MEMORY_BACKUP');
 const nonce=decodeBackupField(packet.nonce,12,12),tag=decodeBackupField(packet.tag,16,16);
 const ciphertext=decodeBackupField(packet.ciphertext,BACKUP_MAX);
 let chunks=[],plain;
 try{
  const decipher=createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  decipher.setAAD(backupAAD(tenant,actor));decipher.setAuthTag(tag);
  chunks.push(decipher.update(ciphertext));chunks.push(decipher.final());
  plain=Buffer.concat(chunks);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
 }catch{deny('MEMORY_BACKUP_AUTH_FAILED');}
 finally{for(const chunk of chunks)chunk.fill(0);plain?.fill(0);}
}
function validateBackup(data){
 if(!exact(data,['version','records'])||data.version!==1||!Array.isArray(data.records)||data.records.length>MAX_SCOPE)deny('INVALID_MEMORY_BACKUP');
 const seen=new Set();let bytes=0;
 const rows=data.records.map(r=>{
  if(!exact(r,['id','kind','title','body','revision','createdAt','updatedAt'])||!idOk(r.id)||seen.has(r.id)||!Number.isSafeInteger(r.revision)||r.revision<1||!Number.isSafeInteger(r.createdAt)||r.createdAt<0||!Number.isSafeInteger(r.updatedAt)||r.updatedAt<r.createdAt)deny('INVALID_MEMORY_BACKUP');
  seen.add(r.id);
  const size=checkEntry({kind:r.kind,title:r.title,body:r.body});bytes+=size;
  return {...r,bytes:size};
 });
 return {rows,bytes};
}

// Trusted local store. Context labels are not authentication. The caller must
// supply a dedicated private database path outside the repository.
export function openMemoryStore(path,{clock=Date.now}={}){
 if(typeof path!=='string'||!path.trim()||path===':memory:'||path.includes('\0'))deny('INVALID_MEMORY_PATH');
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 let closed=false;
 function transaction(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const result=fn();db.exec('COMMIT');return result;}
  catch(e){db.exec('ROLLBACK');throw e;}
 }
 try{
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;');
  transaction(()=>{
   const app=db.prepare('PRAGMA application_id').get().application_id;
   const version=db.prepare('PRAGMA user_version').get().user_version;
   if(app===0&&version===0){
    if(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n!==0)deny('FOREIGN_DATABASE');
    db.exec('CREATE TABLE memory (id TEXT PRIMARY KEY, actor TEXT NOT NULL, tenant TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), revision INTEGER NOT NULL CHECK(revision>0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT; CREATE INDEX memory_scope ON memory(tenant,actor,updated_at,id); PRAGMA application_id=1163152728; PRAGMA user_version=1;');
   }else if(app!==APP_ID||version!==1)deny('UNSUPPORTED_MEMORY_SCHEMA');
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('MEMORY_INTEGRITY_FAILED');
  });
 }catch(e){db.close();throw e;}
 const checkOpen=()=>{if(closed)deny('MEMORY_CLOSED');};
 const time=()=>{const n=clock();if(!Number.isSafeInteger(n)||n<0)deny('INVALID_CLOCK');return n;};
 const select=db.prepare('SELECT * FROM memory WHERE tenant=? AND actor=? AND id=?');
 const scoped=db.prepare('SELECT * FROM memory WHERE tenant=? AND actor=? ORDER BY updated_at DESC,id ASC');
 const count=db.prepare('SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM memory');
 const scopeCount=db.prepare('SELECT count(*) AS n FROM memory WHERE tenant=? AND actor=?');
 function scope(context){
  checkOpen();
  if(!exact(context,['actor','tenant'])||!label(context.actor)||!label(context.tenant))deny('INVALID_MEMORY_SCOPE');
  const {tenant,actor}=context;
  function row(id){checkOpen();if(!idOk(id))deny('INVALID_MEMORY_ID');return select.get(tenant,actor,id);}
  function saveEntry(entry,unique){
   checkOpen();const bytes=checkEntry(entry);
   return transaction(()=>{
    if(unique){
     const existing=db.prepare('SELECT * FROM memory WHERE tenant=? AND actor=? AND kind=? AND title=? AND body=? ORDER BY id LIMIT 1').get(tenant,actor,entry.kind,entry.title,entry.body);
     if(existing)return clean(existing);
    }
    const total=count.get();
    if(total.n>=MAX_TOTAL||scopeCount.get(tenant,actor).n>=MAX_SCOPE||total.bytes+bytes>MAX_BYTES)deny('MEMORY_CAPACITY');
    const id=randomUUID(),now=time();
    db.prepare('INSERT INTO memory(id,actor,tenant,kind,title,body,bytes,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?)').run(id,actor,tenant,entry.kind,entry.title,entry.body,bytes,now,now);
    return clean(row(id));
   });
  }
  function save(entry){return saveEntry(entry,false);}
  // Exact current scoped content only; not a permanent replay tombstone.
  function saveUnique(entry){return saveEntry(entry,true);}
  function update(id,revision,entry){
   checkOpen();const bytes=checkEntry(entry);
   if(!Number.isSafeInteger(revision)||revision<1)deny('INVALID_REVISION');
   return transaction(()=>{
    const old=row(id);if(!old)deny('MEMORY_NOT_FOUND');
    if(old.revision!==revision)deny('MEMORY_CONFLICT');
    if(count.get().bytes-old.bytes+bytes>MAX_BYTES)deny('MEMORY_CAPACITY');
    const now=time();if(now<old.updated_at)deny('INVALID_CLOCK');
    db.prepare('UPDATE memory SET kind=?,title=?,body=?,bytes=?,revision=revision+1,updated_at=? WHERE tenant=? AND actor=? AND id=?').run(entry.kind,entry.title,entry.body,bytes,now,tenant,actor,id);
    return clean(row(id));
   });
  }
  function list(){checkOpen();return scoped.all(tenant,actor).map(clean);}
  function search(query,limit=20){
   checkOpen();
   if(!text(query,256)||!Number.isSafeInteger(limit)||limit<1||limit>50)deny('INVALID_MEMORY_QUERY');
   const q=query.toLowerCase();
   return list().filter(r=>r.title.toLowerCase().includes(q)||r.body.toLowerCase().includes(q)).slice(0,limit);
  }
  function remove(id,revision){
   checkOpen();if(!Number.isSafeInteger(revision)||revision<1)deny('INVALID_REVISION');
   return transaction(()=>{
    const old=row(id);if(!old)deny('MEMORY_NOT_FOUND');
    if(old.revision!==revision)deny('MEMORY_CONFLICT');
    db.prepare('DELETE FROM memory WHERE tenant=? AND actor=? AND id=?').run(tenant,actor,id);
    return true;
   });
  }
  function clear(){
   checkOpen();return transaction(()=>Number(db.prepare('DELETE FROM memory WHERE tenant=? AND actor=?').run(tenant,actor).changes));
  }
  // Backups are explicit, plaintext and scope-bound. The checksum detects
  // inconsistency, not a malicious party capable of rewriting the snapshot.
  function backup(){
   const payload={schema:'eternyx-memory-backup-v1',actor,tenant,records:list()};
   return {...payload,sha256:digest(payload)};
  }
  function restore(snapshot,consent){
   checkOpen();
   if(consent!==MEMORY_RESTORE_CONSENT)deny('MEMORY_RESTORE_CONSENT_REQUIRED');
   if(!exact(snapshot,['schema','actor','tenant','records','sha256'])||snapshot.schema!=='eternyx-memory-backup-v1'||snapshot.actor!==actor||snapshot.tenant!==tenant||!Array.isArray(snapshot.records)||snapshot.records.length>MAX_SCOPE||typeof snapshot.sha256!=='string'||!/^[0-9a-f]{64}$/.test(snapshot.sha256))deny('INVALID_MEMORY_BACKUP');
   const seen=new Set(),records=[];let bytes=0;
   for(const r of snapshot.records){
    if(!exact(r,['id','kind','title','body','revision','createdAt','updatedAt'])||!idOk(r.id)||seen.has(r.id)||!Number.isSafeInteger(r.revision)||r.revision<1||!Number.isSafeInteger(r.createdAt)||r.createdAt<0||!Number.isSafeInteger(r.updatedAt)||r.updatedAt<r.createdAt)deny('INVALID_MEMORY_BACKUP');
    const entry={kind:r.kind,title:r.title,body:r.body};
    bytes+=checkEntry(entry);seen.add(r.id);
    records.push({id:r.id,...entry,revision:r.revision,createdAt:r.createdAt,updatedAt:r.updatedAt});
   }
   if(digest({schema:'eternyx-memory-backup-v1',actor,tenant,records})!==snapshot.sha256)deny('MEMORY_BACKUP_DIGEST_MISMATCH');
   return transaction(()=>{
    if(scopeCount.get(tenant,actor).n!==0)deny('MEMORY_RESTORE_SCOPE_NOT_EMPTY');
    const total=count.get();
    if(total.n+records.length>MAX_TOTAL||total.bytes+bytes>MAX_BYTES)deny('MEMORY_CAPACITY');
    const exists=db.prepare('SELECT 1 FROM memory WHERE id=?');
    const insert=db.prepare('INSERT INTO memory(id,actor,tenant,kind,title,body,bytes,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for(const r of records){
     if(exists.get(r.id))deny('MEMORY_RESTORE_ID_CONFLICT');
     insert.run(r.id,actor,tenant,r.kind,r.title,r.body,Buffer.byteLength(r.title,'utf8')+Buffer.byteLength(r.body,'utf8'),r.revision,r.createdAt,r.updatedAt);
    }
    return {restored:records.length};
   });
  }
  function exportEncrypted(key){
   checkOpen();return sealBackup({version:1,records:list()},key,tenant,actor);
  }
  function restoreEncrypted(packet,key){
   checkOpen();
   const {rows,bytes}=validateBackup(unsealBackup(packet,key,tenant,actor));
   return transaction(()=>{
    if(scopeCount.get(tenant,actor).n!==0)deny('MEMORY_RESTORE_SCOPE_NOT_EMPTY');
    const total=count.get();
    if(total.n+rows.length>MAX_TOTAL||total.bytes+bytes>MAX_BYTES)deny('MEMORY_CAPACITY');
    const collision=db.prepare('SELECT 1 AS found FROM memory WHERE id=?');
    const insert=db.prepare('INSERT INTO memory(id,actor,tenant,kind,title,body,bytes,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for(const r of rows){
     if(collision.get(r.id))deny('MEMORY_RESTORE_ID_CONFLICT');
     insert.run(r.id,actor,tenant,r.kind,r.title,r.body,r.bytes,r.revision,r.createdAt,r.updatedAt);
    }
    return {restored:rows.length};
   });
  }
  return Object.freeze({save,saveUnique,get:id=>clean(row(id)),update,list,search,remove,clear,backup,restore,exportEncrypted,restoreEncrypted,export:()=>({version:1,records:list()})});
 }
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({scope,close});
}
