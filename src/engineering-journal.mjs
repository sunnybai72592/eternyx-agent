import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openSync,closeSync,lstatSync,realpathSync,constants} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
const deny=code=>{throw Error(code);};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const MAX_BYTES=2097152,MAX_RUNS=8,MAX_ENTRIES=64,APP_ID=1163152731;
const ddl=[
 'CREATE TABLE journal_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), actor TEXT NOT NULL, tenant TEXT NOT NULL) STRICT',
 'CREATE TABLE mission_heads (id TEXT PRIMARY KEY NOT NULL, event_id TEXT UNIQUE NOT NULL, head TEXT NOT NULL, snapshot TEXT NOT NULL) STRICT',
 'CREATE TABLE mission_journal (id TEXT NOT NULL, seq INTEGER NOT NULL, previous TEXT, action TEXT NOT NULL, approval TEXT, snapshot_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, PRIMARY KEY(id,seq)) STRICT'
];
function scopeValid(v){return v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===2&&id(v.actor)&&id(v.tenant);}
function encode(v){const s=JSON.stringify(v);if(typeof s!=='string'||Buffer.byteLength(s)>MAX_BYTES)deny('PIPELINE_JOURNAL_LIMIT');return s;}
function database(path,readOnly=false){
 const db=new DatabaseSync(path,{readOnly,allowExtension:false,enableDoubleQuotedStringLiterals:false});
 try{db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000');return db;}catch(e){db.close();throw e;}
}
function validate(db,scope){
 if(db.prepare('PRAGMA application_id').get().application_id!==APP_ID||db.prepare('PRAGMA user_version').get().user_version!==1)deny('PIPELINE_JOURNAL_FORMAT');
 const schemas=db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.sql);
 if(!same(schemas,ddl))deny('PIPELINE_JOURNAL_FORMAT');
 if(!same(db.prepare('SELECT actor,tenant FROM journal_owner').all().map(r=>({...r})),[scope]))deny('PIPELINE_SCOPE_DENIED');
 if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('PIPELINE_JOURNAL_CORRUPT');
}
export function openEngineeringJournal({mode='locked',directory,scope}={}){
 if(mode!=='local-rehearsal')deny('PIPELINE_JOURNAL_LOCKED');
 if(!scopeValid(scope))deny('PIPELINE_SCOPE_DENIED');
 const owner=structuredClone(scope);
 if(typeof directory!=='string'||!isAbsolute(directory)||realpathSync(directory)!==directory)deny('PIPELINE_JOURNAL_PRIVATE');
 const dir=lstatSync(directory);
 if(!dir.isDirectory()||(process.platform!=='win32'&&(dir.uid!==process.getuid()||(dir.mode&0o077)!==0)))deny('PIPELINE_JOURNAL_PRIVATE');
 const path=join(directory,'engineering-missions.sqlite');let created=false;
 try{const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);closeSync(fd);created=true;}catch(e){if(e.code!=='EEXIST')throw e;}
 const file=lstatSync(path);
 if(!file.isFile()||file.nlink!==1||(process.platform!=='win32'&&(file.uid!==process.getuid()||(file.mode&0o077)!==0)))deny('PIPELINE_JOURNAL_PRIVATE');
 if(!created){const probe=database(path,true);try{validate(probe,owner);}finally{probe.close();}}
 const db=database(path);let closed=false;
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
 try{
  db.exec('PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE');
  if(created)tx(()=>{ddl.forEach(sql=>db.exec(sql));db.prepare('INSERT INTO journal_owner VALUES(1,?,?)').run(owner.actor,owner.tenant);db.exec('PRAGMA application_id='+APP_ID+'; PRAGMA user_version=1');});
  validate(db,owner);
 }catch(e){db.close();throw e;}
 function guard(ctx){if(closed)deny('PIPELINE_JOURNAL_CLOSED');if(!same(ctx,owner))deny('PIPELINE_SCOPE_DENIED');}
 function read(runId){
  const head=db.prepare('SELECT * FROM mission_heads WHERE id=?').get(runId);
  const rows=db.prepare('SELECT * FROM mission_journal WHERE id=? ORDER BY seq LIMIT 65').all(runId);
  if(!head){if(rows.length)deny('PIPELINE_JOURNAL_CORRUPT');return null;}
  if(!rows.length||rows.length>MAX_ENTRIES||Buffer.byteLength(head.snapshot)>MAX_BYTES)deny('PIPELINE_JOURNAL_CORRUPT');
  let previous=null;
  for(const [i,row] of rows.entries()){
   const entry={id:runId,seq:i+1,previous,action:row.action,approval:row.approval,snapshotHash:row.snapshot_hash};
   if(row.seq!==entry.seq||row.previous!==previous||hash(entry)!==row.entry_hash)deny('PIPELINE_JOURNAL_CORRUPT');
   previous=row.entry_hash;
  }
  const snapshot=JSON.parse(head.snapshot),last=rows.at(-1);
  if(head.head!==previous||hash(snapshot)!==last.snapshot_hash||snapshot.record?.id!==runId||snapshot.record?.plan?.eventId!==head.event_id||!same(snapshot.record?.scope,owner))deny('PIPELINE_JOURNAL_CORRUPT');
  return {id:runId,head:previous,action:last.action,snapshot,entries:rows.map(row=>({seq:row.seq,action:row.action,approvalHash:row.approval,entryHash:row.entry_hash}))};
 }
 function load(ctx){
  guard(ctx);
  // One read transaction prevents mixed snapshots across concurrent handles.
  return tx(()=>{
   const rows=db.prepare('SELECT id FROM mission_heads ORDER BY rowid LIMIT 9').all();
   if(rows.length>MAX_RUNS||db.prepare('SELECT count(*) AS n FROM mission_journal j LEFT JOIN mission_heads h ON h.id=j.id WHERE h.id IS NULL').get().n)deny('PIPELINE_JOURNAL_CORRUPT');
   return rows.map(r=>read(r.id));
  });
 }
 function append(ctx,{runId,eventId,expectedHead,action,approvalHash=null,snapshot}){
  guard(ctx);
  if(!id(runId)||!id(eventId)||!(expectedHead===null||hex(expectedHead))||typeof action!=='string'||!/^(?:prepare|recover-open|expire|begin:[a-z]+|end:[a-z]+)$/.test(action)||!(approvalHash===null||hex(approvalHash))||snapshot?.record?.id!==runId||snapshot.record.plan?.eventId!==eventId||!same(snapshot.record.scope,owner))deny('PIPELINE_JOURNAL_INVALID');
  const encoded=encode(snapshot),snapshotHash=hash(snapshot);
  return tx(()=>{
   const before=read(runId);
   if((before?.head??null)!==expectedHead)deny('PIPELINE_JOURNAL_STALE');
   if(!before){
    if(action!=='prepare'||db.prepare('SELECT count(*) AS n FROM mission_heads').get().n>=MAX_RUNS)deny('PIPELINE_JOURNAL_LIMIT');
    if(db.prepare('SELECT id FROM mission_heads WHERE event_id=?').get(eventId))deny('PIPELINE_EVENT_CONFLICT');
   }else if(before.snapshot.record.plan.eventId!==eventId)deny('PIPELINE_JOURNAL_INVALID');
   const seq=(before?.entries.length??0)+1;
   if(seq>MAX_ENTRIES)deny('PIPELINE_JOURNAL_LIMIT');
   const entry={id:runId,seq,previous:expectedHead,action,approval:approvalHash,snapshotHash},head=hash(entry);
   db.prepare('INSERT INTO mission_journal VALUES(?,?,?,?,?,?,?)').run(runId,seq,expectedHead,action,approvalHash,snapshotHash,head);
   if(before)db.prepare('UPDATE mission_heads SET head=?,snapshot=? WHERE id=?').run(head,encoded,runId);
   else db.prepare('INSERT INTO mission_heads VALUES(?,?,?,?)').run(runId,eventId,head,encoded);
   return head;
  });
 }
 function inspect(ctx,runId){guard(ctx);return tx(()=>{const row=read(runId);if(!row)deny('PIPELINE_RUN_DENIED');return row;});}
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({load,append,inspect,close});
}
