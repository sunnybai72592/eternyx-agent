import {compileApplicationSchema} from './declarative-schema-engine.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual as same} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const name=v=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,31}$/.test(v)&&!['id','constructor','prototype'].includes(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const table=n=>'"app_'+n+'"',col=n=>'"f_'+n+'"';
const order=(a,b)=>a<b?-1:a>b?1:0;
function expandRows(rows,defaults){
 return rows.map(r=>({entity:r.entity,id:r.id,values:{...r.values,...Object.fromEntries(defaults.filter(d=>d.entity===r.entity).map(d=>[d.field,d.value]))}}));
}
export function compileSchemaMigration(request){
 if(!exact(request,['eventId','before','afterSchema','defaults'])||!exact(request.before,['schema','records'])||!exact(request.afterSchema,['title','entities'])||!Array.isArray(request.afterSchema.entities)||!Array.isArray(request.defaults)||request.defaults.length>32)deny('INVALID_MIGRATION');
 const before=compileApplicationSchema({eventId:request.eventId,schema:request.before.schema,records:request.before.records});
 const target=request.afterSchema.entities;
 if(target.length!==before.schema.entities.length)deny('MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED');
 const required=[],changes=[];
 for(let i=0;i<target.length;i++){
  const old=before.schema.entities[i],next=target[i];
  if(!exact(next,['name','fields'])||next.name!==old.name||!Array.isArray(next.fields)||next.fields.length<old.fields.length||next.fields.length>8)deny('MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED');
  for(let j=0;j<old.fields.length;j++){
   const a=old.fields[j],b=next.fields[j];
   if(!b||a.name!==b.name||a.type!==b.type)deny('MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED');
   if(same(a,b))continue;
   const widened=a.type==='text'&&exact(b,['name','type','maxBytes'])&&int(b.maxBytes,a.maxBytes,256)||
    a.type==='integer'&&exact(b,['name','type','min','max'])&&int(b.min,-1000000,a.min)&&int(b.max,a.max,1000000);
   if(!widened)deny('MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED');
   changes.push({entity:old.name,field:a.name,kind:'widen',before:a,after:b});
  }
  for(const f of next.fields.slice(old.fields.length)){
   if(!f||!name(f.name))deny('INVALID_MIGRATION');
   required.push({entity:old.name,field:f.name});
   changes.push({entity:old.name,field:f.name,kind:'add',after:f});
  }
 }
 if(!changes.length)deny('MIGRATION_NO_CHANGE');
 const defaults=[];
 if(request.defaults.length!==required.length)deny('MIGRATION_DEFAULT_REQUIRED');
 for(const key of required){
  const found=request.defaults.filter(d=>exact(d,['entity','field','value'])&&d.entity===key.entity&&d.field===key.field);
  if(found.length!==1)deny('MIGRATION_DEFAULT_REQUIRED');
  defaults.push({...key,value:found[0].value});
 }
 const after=compileApplicationSchema({eventId:before.eventId,schema:request.afterSchema,records:expandRows(before.records,defaults)});
 // Reject any attempted overwrite of a previous field, including duplicate additions.
 for(const row of before.records){
  const next=after.records.find(r=>r.entity===row.entity&&r.id===row.id);
  if(!next||!Object.entries(row.values).every(([k,v])=>same(v,next.values[k])))deny('MIGRATION_DATA_LOSS');
 }
 return {before,after,defaults,changes};
}
function open(path,readOnly=false){
 const db=new DatabaseSync(path,{readOnly,allowExtension:false,enableDoubleQuotedStringLiterals:false});
 try{db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');if(!readOnly)db.exec('PRAGMA synchronous=FULL');return db;}
 catch(e){db.close();throw e;}
}
function create(db,plan,records){
 for(const ddl of plan.ddl)db.exec(ddl);
 for(const e of plan.schema.entities){
  const columns=['"id"',...e.fields.map(f=>col(f.name))];
  const insert=db.prepare('INSERT INTO '+table(e.name)+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
  for(const row of records.filter(r=>r.entity===e.name))insert.run(row.id,...e.fields.map(f=>f.type==='boolean'?Number(row.values[f.name]):row.values[f.name]));
 }
}
function observe(db,plan){
 const rows=plan.schema.entities.flatMap(e=>db.prepare('SELECT "id",'+e.fields.map(f=>col(f.name)).join(',')+' FROM '+table(e.name)+' ORDER BY "id" COLLATE BINARY').all().map(row=>({entity:e.name,id:row.id,values:Object.fromEntries(e.fields.map(f=>[f.name,f.type==='boolean'?row['f_'+f.name]===1:row['f_'+f.name]]))})));
 const schema=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(x=>({...x}));
 const expected=plan.schema.entities.map((e,i)=>({name:'app_'+e.name,sql:plan.ddl[i]})).sort((a,b)=>order(a.name,b.name));
 if(!same(rows,plan.records)||!same(schema,expected)||db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)deny('MIGRATION_INTEGRITY_FAILED');
 return {rows,summary:{records:rows.length,recordsHash:hash(rows),schemaHash:hash(schema),foreignKeyViolations:0}};
}
function transaction(db,fn,commit){
 db.exec('BEGIN IMMEDIATE');
 try{const result=fn();db.exec(commit?'COMMIT':'ROLLBACK');return result;}
 catch(e){db.exec('ROLLBACK');throw e;}
}
function migrate(db,plan,commit){
 return transaction(db,()=>{
  const original=observe(db,plan.before).rows;
  // Drop dependents before parents, recreate in compiler dependency order.
  // Source rows are read from the actual database, not substituted from target seeds.
  for(const e of [...plan.before.schema.entities].reverse())db.exec('DROP TABLE '+table(e.name));
  create(db,plan.after,expandRows(original,plan.defaults));
  return observe(db,plan.after).summary;
 },commit);
}
function rehearse(plan){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-migration-')),path=join(dir,'fixture.sqlite');
 let db=null;
 const close=()=>{if(db){db.close();db=null;}};
 try{
  db=open(path);
  transaction(db,()=>create(db,plan.before,plan.before.records),true);
  const baseline=observe(db,plan.before).summary;
  const uncommitted=migrate(db,plan,false);
  close();db=open(path,true);
  const rolledBack=observe(db,plan.before).summary;
  if(!same(baseline,rolledBack))deny('MIGRATION_ROLLBACK_FAILED');
  close();db=open(path);
  const committed=migrate(db,plan,true);
  close();db=open(path,true);
  const reopened=observe(db,plan.after).summary;
  if(!same(uncommitted,committed)||!same(committed,reopened)||baseline.records!==reopened.records)deny('MIGRATION_INTEGRITY_FAILED');
  return {baseline,uncommitted,rolledBack,committed,reopened,changes:plan.changes.length,rollbackVerified:true,commitVerified:true,originalValuesPreserved:true};
 }finally{try{close();}finally{rmSync(dir,{recursive:true,force:true});}}
}
export function createSchemaMigrationEngine({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('MIGRATION_ENGINE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))deny('INVALID_MIGRATION_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const guard=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('MIGRATION_SCOPE_DENIED');};
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('MIGRATION_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;};
 const copy=v=>structuredClone(v);
 function prepare(ctx,request){
  guard(ctx);const plan=compileSchemaMigration(request),manifest={schema:'eternyx-schema-migration-review-v1',scope:{...owner},plan},reviewHash=hash(manifest);
  if(events.has(plan.before.eventId)){const r=get(ctx,events.get(plan.before.eventId));if(r.reviewHash!==reviewHash)deny('MIGRATION_EVENT_CONFLICT');return copy(r);}
  if(runs.size>=maxRuns)deny('MIGRATION_CAPACITY');
  const t=now(),r={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(r.id,r);events.set(plan.before.eventId,r.id);return copy(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('MIGRATION_APPROVAL_REQUIRED');
  const r=get(ctx,approval.id);
  if(r.state!=='awaiting_review')deny('MIGRATION_RUN_INACTIVE');
  if(approval.reviewHash!==r.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)deny('MIGRATION_APPROVAL_REQUIRED');
  r.state='running';
  try{
   const body={schema:'eternyx-schema-migration-receipt-v1',reviewHash:r.reviewHash,...rehearse(r.manifest.plan),externalActions:false};
   r.result={...body,resultHash:hash(body)};r.state='completed';
  }catch(e){r.state='failed';r.error=['MIGRATION_INTEGRITY_FAILED','MIGRATION_ROLLBACK_FAILED'].includes(e.message)?e.message:'MIGRATION_REHEARSAL_FAILED';}
  return copy(r);
 }
 function cancel(ctx,id){const r=get(ctx,id);if(r.state!=='awaiting_review')deny('MIGRATION_RUN_INACTIVE');r.state='cancelled';return copy(r);}
 function verify(ctx,id,receipt){const r=get(ctx,id);if(r.state!=='completed'||!same(r.result,receipt))return false;const {resultHash,...body}=receipt;return resultHash===hash(body)&&body.reviewHash===r.reviewHash;}
 return Object.freeze({prepare,execute,cancel,verify,inspect:(ctx,id)=>copy(get(ctx,id))});
}
