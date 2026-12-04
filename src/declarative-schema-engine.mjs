import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual as same} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const name=v=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,31}$/.test(v)&&!['id','constructor','prototype'].includes(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const text=(v,max)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&v.trim().length>0&&Buffer.byteLength(v)<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const table=n=>'"app_'+n+'"',col=n=>'"f_'+n+'"';
const order=(a,b)=>a<b?-1:a>b?1:0;
const invalid=()=>deny('INVALID_SCHEMA_SPEC');
// Only bounded identifiers, types and integer limits become SQL syntax.
// All data values use placeholders. References must target earlier entities.
export function compileApplicationSchema(request){
 if(!exact(request,['eventId','schema','records'])||!id(request.eventId)||!exact(request.schema,['title','entities'])||!text(request.schema.title,120)||!Array.isArray(request.schema.entities)||!int(request.schema.entities.length,1,4)||!Array.isArray(request.records)||!int(request.records.length,1,32))invalid();
 const entities=[],known=new Map(),ddl=[];
 for(const e of request.schema.entities){
  if(!exact(e,['name','fields'])||!name(e.name)||known.has(e.name)||!Array.isArray(e.fields)||!int(e.fields.length,1,8))invalid();
  const fields=[],seen=new Set(),defs=['"id" TEXT PRIMARY KEY NOT NULL CHECK(length("id") BETWEEN 1 AND 64 AND "id" NOT GLOB \'*[^A-Za-z0-9_-]*\')'];
  for(const f of e.fields){
   if(!f||!name(f.name)||seen.has(f.name))invalid();
   const c=col(f.name);let field,definition;
   switch(f.type){
    case 'text':
     if(!exact(f,['name','type','maxBytes'])||!int(f.maxBytes,1,256))invalid();
     field={name:f.name,type:f.type,maxBytes:f.maxBytes};
     definition=c+' TEXT NOT NULL CHECK(length(CAST('+c+' AS BLOB)) BETWEEN 1 AND '+f.maxBytes+' AND instr('+c+',char(0))=0)';break;
    case 'integer':
     if(!exact(f,['name','type','min','max'])||!int(f.min,-1000000,1000000)||!int(f.max,f.min,1000000))invalid();
     field={name:f.name,type:f.type,min:f.min,max:f.max};
     definition=c+' INTEGER NOT NULL CHECK('+c+' BETWEEN '+f.min+' AND '+f.max+')';break;
    case 'boolean':
     if(!exact(f,['name','type']))invalid();
     field={name:f.name,type:f.type};definition=c+' INTEGER NOT NULL CHECK('+c+' IN (0,1))';break;
    case 'reference':
     if(!exact(f,['name','type','target'])||!known.has(f.target))invalid();
     field={name:f.name,type:f.type,target:f.target};
     definition=c+' TEXT NOT NULL REFERENCES '+table(f.target)+'("id") ON DELETE RESTRICT ON UPDATE RESTRICT';break;
    default:invalid();
   }
   fields.push(field);defs.push(definition);seen.add(f.name);
  }
  const entity={name:e.name,fields};entities.push(entity);known.set(e.name,entity);
  ddl.push('CREATE TABLE '+table(e.name)+' ('+defs.join(', ')+') STRICT');
 }
 const byEntity=new Map(entities.map(e=>[e.name,new Map()]));
 for(const r of request.records){
  if(!exact(r,['entity','id','values'])||!known.has(r.entity)||!id(r.id)||byEntity.get(r.entity).has(r.id))invalid();
  const fields=known.get(r.entity).fields;
  if(!exact(r.values,fields.map(f=>f.name)))invalid();
  const values={};
  for(const f of fields){
   const v=r.values[f.name];
   if(f.type==='text'&&!text(v,f.maxBytes)||f.type==='integer'&&!int(v,f.min,f.max)||f.type==='boolean'&&typeof v!=='boolean'||f.type==='reference'&&!id(v))invalid();
   values[f.name]=v;
  }
  byEntity.get(r.entity).set(r.id,{entity:r.entity,id:r.id,values});
 }
 const records=[];
 for(const e of entities){
  // A seeded row per table is mandatory so every constraint can be probed.
  if(!byEntity.get(e.name).size)invalid();
  for(const row of [...byEntity.get(e.name).values()].sort((a,b)=>order(a.id,b.id))){
   for(const f of e.fields)if(f.type==='reference'&&!byEntity.get(f.target).has(row.values[f.name]))invalid();
   records.push(row);
  }
 }
 return {eventId:request.eventId,schema:{title:request.schema.title,entities},records,ddl};
}
function checkConstraint(db,statement,args){
 db.exec('SAVEPOINT constraint_probe');
 let denied=false;
 try{db.prepare(statement).run(...args);}
 catch(e){if(e.code!=='ERR_SQLITE_ERROR'||(e.errcode&255)!==19)throw e;denied=true;}
 finally{db.exec('ROLLBACK TO constraint_probe; RELEASE constraint_probe');}
 if(!denied)deny('SCHEMA_CONSTRAINT_MISSING');
}
function rehearse(plan){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-schema-')),path=join(dir,'application.sqlite');
 let db;const checks=[];
 try{
  db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  for(const sql of plan.ddl)db.exec(sql);
  for(const e of plan.schema.entities){
   const columns=['"id"',...e.fields.map(f=>col(f.name))];
   const insert=db.prepare('INSERT INTO '+table(e.name)+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
   for(const r of plan.records.filter(r=>r.entity===e.name))insert.run(r.id,...e.fields.map(f=>f.type==='boolean'?Number(r.values[f.name]):r.values[f.name]));
  }
  db.exec('COMMIT');
  for(const e of plan.schema.entities){
   const r=plan.records.find(r=>r.entity===e.name);
   checkConstraint(db,'INSERT INTO '+table(e.name)+' SELECT * FROM '+table(e.name)+' WHERE "id"=?',[r.id]);
   checks.push({entity:e.name,field:'id',constraint:'unique',denied:true});
   for(const f of e.fields){
    const update='UPDATE '+table(e.name)+' SET '+col(f.name)+'=? WHERE "id"=?';
    checkConstraint(db,update,[null,r.id]);checks.push({entity:e.name,field:f.name,constraint:'required',denied:true});
    const bad=f.type==='text'?'x'.repeat(f.maxBytes+1):f.type==='integer'?f.max+1:f.type==='boolean'?2:'!';
    checkConstraint(db,update,[bad,r.id]);checks.push({entity:e.name,field:f.name,constraint:f.type,denied:true});
    if(f.type==='reference'){
     checkConstraint(db,'DELETE FROM '+table(f.target)+' WHERE "id"=?',[r.values[f.name]]);
     checks.push({entity:e.name,field:f.name,constraint:'restrict-delete',denied:true});
    }
   }
  }
  db.close();db=null;
  // Independent reopened connection checks persisted data and relation integrity.
  db=new DatabaseSync(path,{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
  if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)deny('SCHEMA_DB_INTEGRITY');
  const records=[],tables=[];
  for(const e of plan.schema.entities){
   const columns=['"id"',...e.fields.map(f=>col(f.name))];
   const rows=db.prepare('SELECT '+columns.join(',')+' FROM '+table(e.name)+' ORDER BY "id" COLLATE BINARY').all();
   for(const row of rows){
    const values=Object.fromEntries(e.fields.map(f=>[f.name,f.type==='boolean'?row['f_'+f.name]===1:row['f_'+f.name]]));
    records.push({entity:e.name,id:row.id,values});
   }
   tables.push({entity:e.name,records:rows.length});
  }
  if(!same(records,plan.records))deny('SCHEMA_DATA_MISMATCH');
  const actual=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(x=>({...x}));
  const expected=plan.schema.entities.map((e,i)=>({name:'app_'+e.name,sql:plan.ddl[i]})).sort((a,b)=>order(a.name,b.name));
  if(!same(actual,expected))deny('SCHEMA_DDL_MISMATCH');
  return {tables,checks,recordsHash:hash(records),schemaHash:hash(actual),foreignKeyViolations:0,integrity:'ok'};
 }finally{try{db?.close();}finally{rmSync(dir,{recursive:true,force:true});}}
}
// Trusted local operator, never a remote API or general SQL runner.
export function createDeclarativeSchemaEngine({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('SCHEMA_ENGINE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))deny('INVALID_SCHEMA_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const guard=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('SCHEMA_SCOPE_DENIED');};
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('SCHEMA_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;};
 const copy=v=>structuredClone(v);
 function prepare(ctx,request){
  guard(ctx);const plan=compileApplicationSchema(request),manifest={schema:'eternyx-relational-schema-review-v1',scope:{...owner},plan},reviewHash=hash(manifest);
  if(events.has(plan.eventId)){const r=get(ctx,events.get(plan.eventId));if(r.reviewHash!==reviewHash)deny('SCHEMA_EVENT_CONFLICT');return copy(r);}
  if(runs.size>=maxRuns)deny('SCHEMA_CAPACITY');
  const t=now(),r={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(r.id,r);events.set(plan.eventId,r.id);return copy(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('SCHEMA_APPROVAL_REQUIRED');
  const r=get(ctx,approval.id);
  if(r.state!=='awaiting_review')deny('SCHEMA_RUN_INACTIVE');
  if(approval.reviewHash!==r.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)deny('SCHEMA_APPROVAL_REQUIRED');
  r.state='running';
  try{
   const evidence=rehearse(r.manifest.plan),body={schema:'eternyx-relational-schema-receipt-v1',reviewHash:r.reviewHash,...evidence,externalActions:false};
   r.result={...body,resultHash:hash(body)};r.state='completed';
  }catch(e){r.state='failed';r.error=['SCHEMA_CONSTRAINT_MISSING','SCHEMA_DB_INTEGRITY','SCHEMA_DATA_MISMATCH','SCHEMA_DDL_MISMATCH'].includes(e.message)?e.message:'SCHEMA_REHEARSAL_FAILED';}
  return copy(r);
 }
 function cancel(ctx,id){const r=get(ctx,id);if(r.state!=='awaiting_review')deny('SCHEMA_RUN_INACTIVE');r.state='cancelled';return copy(r);}
 function verify(ctx,id,receipt){const r=get(ctx,id);if(r.state!=='completed'||!same(receipt,r.result))return false;const {resultHash,...body}=receipt;return resultHash===hash(body)&&body.reviewHash===r.reviewHash;}
 return Object.freeze({prepare,execute,cancel,verify,inspect:(ctx,id)=>copy(get(ctx,id))});
}
