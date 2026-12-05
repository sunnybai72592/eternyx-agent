import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openSync,closeSync,lstatSync,realpathSync,constants} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyProjectReleasePackage,replayProjectReleasePackage,PROJECT_PACKAGE_MAX_BYTES} from './project-release-engine.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const copy=v=>structuredClone(v);
const MAX_PROJECTS=8,MAX_RELEASES=8,MAX_TOTAL=16,APP_ID=1163152730;
export const REGISTRY_CHECKPOINT_MAX_BYTES=9*PROJECT_PACKAGE_MAX_BYTES;
const ddl=[
 'CREATE TABLE registry_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), actor TEXT NOT NULL, tenant TEXT NOT NULL) STRICT',
 'CREATE TABLE releases (project_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=2), event_id TEXT NOT NULL, package_hash TEXT NOT NULL UNIQUE, parent_hash TEXT, source_hash TEXT NOT NULL, candidate_hash TEXT NOT NULL, package_json TEXT NOT NULL, PRIMARY KEY(project_id,revision), UNIQUE(project_id,event_id)) STRICT'
];
function bound(v,limit){
 let s;try{s=JSON.stringify(v);}catch{deny('REGISTRY_INVALID_PACKAGE');}
 if(typeof s!=='string'||Buffer.byteLength(s)>limit)deny('REGISTRY_PACKAGE_LIMIT');
 return s;
}
function checkedPackage(pkg,scope){
 bound(pkg,PROJECT_PACKAGE_MAX_BYTES);
 verifyProjectReleasePackage(pkg);
 if(!same(pkg.manifest.scope,scope))deny('REGISTRY_SCOPE_DENIED');
 const p=pkg.manifest.plan,l=pkg.receipt.release;
 return {projectId:p.projectId,revision:p.targetRevision,eventId:p.eventId,packageHash:pkg.packageHash,sourceHash:l.sourceHash,candidateHash:l.candidateHash,pkg};
}
function checkLink(previous,next){
 if(previous&&(next.revision!==previous.revision+1||next.sourceHash!==previous.candidateHash||!same(next.pkg.manifest.plan.before,previous.pkg.manifest.plan.after)))deny('REGISTRY_LINEAGE_MISMATCH');
}
function verifyCheckpoint(checkpoint,scope){
 bound(checkpoint,REGISTRY_CHECKPOINT_MAX_BYTES);
 if(!exact(checkpoint,['schema','scope','projectId','packages','headHash','checkpointHash'])||checkpoint.schema!=='eternyx-project-checkpoint-v1'||!same(checkpoint.scope,scope)||!id(checkpoint.projectId)||!Array.isArray(checkpoint.packages)||checkpoint.packages.length<1||checkpoint.packages.length>MAX_RELEASES||!hex(checkpoint.headHash)||!hex(checkpoint.checkpointHash))deny('REGISTRY_INVALID_CHECKPOINT');
 const {checkpointHash,...body}=checkpoint;if(hash(body)!==checkpointHash)deny('REGISTRY_CHECKPOINT_MISMATCH');
 const rows=[],seen=new Set();
 for(const pkg of checkpoint.packages){
  const next=checkedPackage(pkg,scope);
  if(next.projectId!==checkpoint.projectId||seen.has(next.eventId))deny('REGISTRY_LINEAGE_MISMATCH');
  checkLink(rows.at(-1),next);seen.add(next.eventId);rows.push(next);
 }
 if(rows.at(-1).packageHash!==checkpoint.headHash)deny('REGISTRY_CHECKPOINT_MISMATCH');
 return rows;
}
export function verifyEngineeringCheckpoint(checkpoint,scope){
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant))deny('REGISTRY_SCOPE_DENIED');
 const rows=verifyCheckpoint(checkpoint,scope);
 return {state:'consistent',projectId:checkpoint.projectId,headHash:checkpoint.headHash,releases:rows.length,historicalExecutionAuthenticated:false};
}
function ensurePrivateDirectory(directory){
 if(typeof directory!=='string'||!isAbsolute(directory))deny('REGISTRY_PRIVATE_DIRECTORY_REQUIRED');
 const real=realpathSync(directory),stat=lstatSync(real);
 if(!stat.isDirectory()||real!==directory)deny('REGISTRY_PRIVATE_DIRECTORY_REQUIRED');
 if(process.platform!=='win32'&&(stat.uid!==process.getuid()||(stat.mode&0o077)!==0))deny('REGISTRY_PRIVATE_DIRECTORY_REQUIRED');
 return real;
}
function inspectFile(path){
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.nlink!==1||(process.platform!=='win32'&&(stat.uid!==process.getuid()||(stat.mode&0o077)!==0)))deny('REGISTRY_PRIVATE_FILE_REQUIRED');
}
function openDb(path,readOnly=false){
 const db=new DatabaseSync(path,{readOnly,allowExtension:false,enableDoubleQuotedStringLiterals:false});
 try{db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000');return db;}catch(e){db.close();throw e;}
}
function validateDb(db,scope){
 if(db.prepare('PRAGMA application_id').get().application_id!==APP_ID||db.prepare('PRAGMA user_version').get().user_version!==1)deny('REGISTRY_FORMAT_MISMATCH');
 const actual=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.sql);
 if(!same(actual,ddl))deny('REGISTRY_FORMAT_MISMATCH');
 const owners=db.prepare('SELECT actor,tenant FROM registry_owner').all().map(r=>({...r}));
 if(!same(owners,[scope]))deny('REGISTRY_SCOPE_DENIED');
 if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')deny('REGISTRY_CORRUPT');
}
export function openEngineeringRegistry({mode='locked',directory,scope}={}){
 if(mode!=='local-rehearsal')deny('REGISTRY_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant))deny('REGISTRY_SCOPE_DENIED');
 const owner=copy(scope),path=join(ensurePrivateDirectory(directory),'engineering-registry.sqlite');
 let created=false;
 try{const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);closeSync(fd);created=true;}
 catch(e){if(e.code!=='EEXIST')throw e;}
 inspectFile(path);
 if(!created){const probe=openDb(path,true);try{validateDb(probe,owner);}finally{probe.close();}}
 const db=openDb(path);let closed=false;
 function transaction(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const v=fn();db.exec('COMMIT');return v;}
  catch(e){db.exec('ROLLBACK');throw e;}
 }
 try{
  db.exec('PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE');
  if(created)transaction(()=>{for(const sql of ddl)db.exec(sql);db.prepare('INSERT INTO registry_owner VALUES(1,?,?)').run(owner.actor,owner.tenant);db.exec('PRAGMA application_id='+APP_ID+'; PRAGMA user_version=1');});
  validateDb(db,owner);
 }catch(e){db.close();throw e;}
 function guard(ctx){if(closed)deny('REGISTRY_CLOSED');if(!same(ctx,owner))deny('REGISTRY_SCOPE_DENIED');}
 function chain(projectId){
  if(!id(projectId))deny('REGISTRY_INVALID_PROJECT');
  const rows=db.prepare('SELECT * FROM releases WHERE project_id=? ORDER BY revision LIMIT 9').all(projectId);
  if(rows.length>MAX_RELEASES)deny('REGISTRY_CORRUPT');
  const result=[],events=new Set();
  for(const row of rows){
   if(typeof row.package_json!=='string'||Buffer.byteLength(row.package_json)>PROJECT_PACKAGE_MAX_BYTES)deny('REGISTRY_CORRUPT');
   const pkg=JSON.parse(row.package_json),next=checkedPackage(pkg,owner);
   if(next.projectId!==row.project_id||next.revision!==row.revision||next.eventId!==row.event_id||next.packageHash!==row.package_hash||next.sourceHash!==row.source_hash||next.candidateHash!==row.candidate_hash||row.parent_hash!==(result.at(-1)?.packageHash??null)||events.has(next.eventId))deny('REGISTRY_CORRUPT');
   checkLink(result.at(-1),next);events.add(next.eventId);result.push(next);
  }
  return result;
 }
 function capacity(add,newProject,existing){
  const total=db.prepare('SELECT count(*) AS n,count(DISTINCT project_id) AS projects FROM releases').get();
  if(total.n+add>MAX_TOTAL||existing+add>MAX_RELEASES||total.projects+Number(newProject)>MAX_PROJECTS)deny('REGISTRY_CAPACITY');
 }
 const insert=db.prepare('INSERT INTO releases VALUES(?,?,?,?,?,?,?,?)');
 function save(row,parent){insert.run(row.projectId,row.revision,row.eventId,row.packageHash,parent,row.sourceHash,row.candidateHash,bound(row.pkg,PROJECT_PACKAGE_MAX_BYTES));}
 const brief=(row,parent)=>({projectId:row.projectId,revision:row.revision,packageHash:row.packageHash,parentHash:parent,candidateHash:row.candidateHash,resultHash:row.pkg.receipt.resultHash});
 function publish(ctx,request){
  guard(ctx);
  if(!exact(request,['package','expectedHead','confirmation'])||!(request.expectedHead===null||hex(request.expectedHead)))deny('REGISTRY_INVALID_REQUEST');
  const pkg=copy(request.package),row=checkedPackage(pkg,owner);
  if(request.confirmation!=='PUBLISH '+row.packageHash)deny('REGISTRY_APPROVAL_REQUIRED');
  const expected=request.expectedHead;
  function admit(rows){
   const head=rows.at(-1);
   if((head?.packageHash??null)!==expected)deny('REGISTRY_STALE_HEAD');
   if(rows.some(r=>r.eventId===row.eventId))deny('REGISTRY_EVENT_CONFLICT');
   checkLink(head,row);
  }
  admit(chain(row.projectId));
  replayProjectReleasePackage(pkg,'REPLAY '+row.packageHash);
  return transaction(()=>{
   const rows=chain(row.projectId);admit(rows);capacity(1,!rows.length,rows.length);
   save(row,expected);
   return {state:'published',...brief(row,expected)};
  });
 }
 function list(ctx){
  guard(ctx);
  const projects=db.prepare('SELECT DISTINCT project_id FROM releases ORDER BY project_id LIMIT 9').all();
  if(projects.length>MAX_PROJECTS)deny('REGISTRY_CORRUPT');
  return projects.map(({project_id})=>{const rows=chain(project_id),head=rows.at(-1);return {...brief(head,rows.at(-2)?.packageHash??null),releases:rows.length};});
 }
 function history(ctx,projectId){
  guard(ctx);return chain(projectId).map((r,i,rows)=>brief(r,rows[i-1]?.packageHash??null));
 }
 function inspect(ctx,projectId,revision){
  guard(ctx);const row=chain(projectId).find(r=>r.revision===revision);
  if(!row)deny('REGISTRY_RELEASE_NOT_FOUND');return copy(row.pkg);
 }
 function compare(ctx,projectId,from,to){
  const a=inspect(ctx,projectId,from).manifest.plan.after,b=inspect(ctx,projectId,to).manifest.plan.after;
  const names=[...new Set([...a,...b].map(f=>f.path))].sort();
  return {projectId,from,to,changes:names.flatMap(path=>{
   const before=a.find(f=>f.path===path),after=b.find(f=>f.path===path);
   return same(before,after)?[]:[{path,before:before?.content??null,after:after?.content??null}];
  })};
 }
 function checkpoint(ctx,request){
  guard(ctx);
  if(!exact(request,['projectId','expectedHead','confirmation'])||!hex(request.expectedHead))deny('REGISTRY_INVALID_REQUEST');
  const rows=chain(request.projectId),head=rows.at(-1);
  if(!head||head.packageHash!==request.expectedHead)deny('REGISTRY_STALE_HEAD');
  if(request.confirmation!=='CHECKPOINT '+head.packageHash)deny('REGISTRY_APPROVAL_REQUIRED');
  const body={schema:'eternyx-project-checkpoint-v1',scope:copy(owner),projectId:request.projectId,packages:rows.map(r=>r.pkg),headHash:head.packageHash};
  const result={...body,checkpointHash:hash(body)};verifyCheckpoint(result,owner);return result;
 }
 function restore(ctx,request){
  guard(ctx);
  if(!exact(request,['checkpoint','confirmation']))deny('REGISTRY_INVALID_REQUEST');
  const snapshot=copy(request.checkpoint),rows=verifyCheckpoint(snapshot,owner);
  if(request.confirmation!=='RESTORE '+snapshot.checkpointHash)deny('REGISTRY_APPROVAL_REQUIRED');
  if(chain(snapshot.projectId).length)deny('REGISTRY_RESTORE_TARGET_EXISTS');
  for(const row of rows)replayProjectReleasePackage(row.pkg,'REPLAY '+row.packageHash);
  return transaction(()=>{
   if(chain(snapshot.projectId).length)deny('REGISTRY_RESTORE_TARGET_EXISTS');
   capacity(rows.length,true,0);
   rows.forEach((r,i)=>save(r,rows[i-1]?.packageHash??null));
   return {state:'restored',projectId:snapshot.projectId,headHash:snapshot.headHash,releases:rows.length};
  });
 }
 function close(){if(!closed){db.close();closed=true;}}
 return Object.freeze({publish,list,history,inspect,compare,checkpoint,restore,close});
}
