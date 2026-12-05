import {compileApplicationSchema} from './declarative-schema-engine.mjs';
import {createHash,randomUUID,randomBytes,timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual as same} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const digest=v=>createHash('sha256').update(v).digest('hex');
const table=n=>'"app_'+n+'"',col=n=>'"f_'+n+'"';
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const invalid=()=>deny('INVALID_RELATIONAL_APP');
export function compileRelationalApplication(request){
 if(!exact(request,['eventId','schema','records','operations'])||!Array.isArray(request.operations)||!int(request.operations.length,1,4))invalid();
 const initial=compileApplicationSchema({eventId:request.eventId,schema:request.schema,records:request.records});
 if(initial.schema.entities.some(e=>e.name==='events_ledger'))invalid();
 let state=initial.records;
 const operations=[],snapshots=[];
 for(const [index,o] of request.operations.entries()){
  const kind=o?.operation;
  const keys=kind==='create'||kind==='update'?['operation','entity','id','values']:kind==='delete'?['operation','entity','id']:null;
  if(!keys||!exact(o,keys)||!id(o.id)||!initial.schema.entities.some(e=>e.name===o.entity))invalid();
  const old=state.find(r=>r.entity===o.entity&&r.id===o.id);
  if(kind==='create'?!!old:!old)invalid();
  const next=state.filter(r=>!(r.entity===o.entity&&r.id===o.id));
  if(kind!=='delete')next.push({entity:o.entity,id:o.id,values:o.values});
  // Reuse compiler to validate all types, row counts, references and the
  // invariant of at least one seeded row per entity after each operation.
  const validated=compileApplicationSchema({eventId:initial.eventId,schema:initial.schema,records:next});
  state=validated.records;
  const after=state.find(r=>r.entity===o.entity&&r.id===o.id)??null;
  if(kind==='update'&&same(old,after))invalid();
  operations.push({event:initial.eventId+'-'+(index+1),operation:kind,entity:o.entity,id:o.id,...(after?{values:after.values}:{})});
  snapshots.push(state);
 }
 return {initial,operations,snapshots};
}
function readRows(db,entities){
 return entities.flatMap(e=>db.prepare('SELECT "id",'+e.fields.map(f=>col(f.name)).join(',')+' FROM '+table(e.name)+' ORDER BY "id" COLLATE BINARY').all().map(row=>({entity:e.name,id:row.id,values:Object.fromEntries(e.fields.map(f=>[f.name,f.type==='boolean'?row['f_'+f.name]===1:row['f_'+f.name]]))})));
}
function insert(db,e,row){
 const columns=['"id"',...e.fields.map(f=>col(f.name))];
 return db.prepare('INSERT INTO '+table(e.name)+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')').run(row.id,...e.fields.map(f=>f.type==='boolean'?Number(row.values[f.name]):row.values[f.name]));
}
const open=path=>{
 const db=new DatabaseSync(path,{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
 return db;
};
function ledger(db){return db.prepare('SELECT sequence,event,entity,operation,row_id FROM app_events_ledger ORDER BY sequence').all().map(x=>({...x}));}
function expectedLedger(ops){return ops.map((o,i)=>({sequence:i+1,event:o.event,entity:o.entity,operation:o.operation,row_id:o.id}));}
function html(plan,rows){
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'+escape(plan.initial.schema.title)+'</title></head><body><main><h1>'+escape(plan.initial.schema.title)+'</h1>'+plan.initial.schema.entities.map(e=>'<section><h2>'+escape(e.name)+'</h2><table><caption>'+escape(e.name)+'</caption><thead><tr><th scope="col">ID</th>'+e.fields.map(f=>'<th scope="col">'+escape(f.name)+'</th>').join('')+'</tr></thead><tbody>'+rows.filter(r=>r.entity===e.name).map(r=>'<tr><td>'+escape(r.id)+'</td>'+e.fields.map(f=>'<td>'+escape(r.values[f.name])+'</td>').join('')+'</tr>').join('')+'</tbody></table></section>').join('')+'</main></body></html>';
}
async function withServer(db,plan,token,signal,fn){
 const entities=plan.initial.schema.entities, routes=new Map(entities.map(e=>['/api/records/'+e.name,e.name]));
 const server=createServer({requestTimeout:5000,headersTimeout:3000},async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const json=(status,v)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(v));};
  const supplied=req.headers['x-acceptance-token'];
  if(req.headers.host!=='127.0.0.1:'+server.address().port||req.headers.origin!==undefined||Object.keys(req.headers).some(k=>k==='forwarded'||k==='via'||k.startsWith('x-forwarded-'))||typeof supplied!=='string'||Buffer.byteLength(supplied)!==64||!timingSafeEqual(Buffer.from(supplied),Buffer.from(token)))return json(403,{error:'DENIED'});
  try{
   if(req.method==='GET'&&routes.has(req.url))return json(200,{records:readRows(db,entities).filter(r=>r.entity===routes.get(req.url))});
   if(req.method==='GET'&&req.url==='/'){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(html(plan,readRows(db,entities)));
   }
   if(req.url!=='/api/mutate')return json(404,{error:'NOT_FOUND'});
   if(req.method!=='POST')return json(405,{error:'METHOD_DENIED'});
   if(req.headers['content-type']!=='application/json'||!/^\d+$/.test(req.headers['content-length']??'')||Number(req.headers['content-length'])>8192)return json(400,{error:'INVALID_BODY'});
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>8192)return json(400,{error:'INVALID_BODY'});chunks.push(chunk);}
   let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return json(400,{error:'INVALID_BODY'});}
   const index=plan.operations.findIndex(o=>same(o,v));
   if(index<0)return json(403,{error:'UNREVIEWED'});
   const op=plan.operations[index],e=entities.find(e=>e.name===op.entity);
   db.exec('BEGIN IMMEDIATE');
   try{
    const events=ledger(db);
    if(events.some(x=>x.event===op.event)){db.exec('ROLLBACK');return json(409,{error:'ALREADY_APPLIED'});}
    if(events.length!==index){db.exec('ROLLBACK');return json(409,{error:'OUT_OF_ORDER'});}
    const expected=index?plan.snapshots[index-1]:plan.initial.records;
    if(!same(events,expectedLedger(plan.operations.slice(0,index)))||!same(readRows(db,entities),expected)){db.exec('ROLLBACK');return json(409,{error:'STALE_STATE'});}
    let result;
    if(op.operation==='create')result=insert(db,e,op);
    else if(op.operation==='update')result=db.prepare('UPDATE '+table(e.name)+' SET '+e.fields.map(f=>col(f.name)+'=?').join(',')+' WHERE "id"=?').run(...e.fields.map(f=>f.type==='boolean'?Number(op.values[f.name]):op.values[f.name]),op.id);
    else result=db.prepare('DELETE FROM '+table(e.name)+' WHERE "id"=?').run(op.id);
    if(result.changes!==1||!same(readRows(db,entities),plan.snapshots[index]))deny('RELATIONAL_STATE_MISMATCH');
    db.prepare('INSERT INTO app_events_ledger VALUES(?,?,?,?,?)').run(index+1,op.event,op.entity,op.operation,op.id);
    db.exec('COMMIT');return json(200,{applied:true});
   }catch(e){db.exec('ROLLBACK');throw e;}
  }catch{if(!res.headersSent)return json(500,{error:'APP_FAILED'});res.destroy();}
 });
 server.maxConnections=8;
 try{
  signal.throwIfAborted();
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  signal.throwIfAborted();
  return await fn('http://127.0.0.1:'+server.address().port);
 }finally{
  await new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
 }
}
async function rehearse(plan,signal){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-relational-')),path=join(dir,'app.sqlite'),token=randomBytes(32).toString('hex'),checks=[];
 const entities=plan.initial.schema.entities;let db;
 try{
  db=open(path);
  db.exec('BEGIN IMMEDIATE');
  for(const ddl of plan.initial.ddl)db.exec(ddl);
  db.exec('CREATE TABLE app_events_ledger(sequence INTEGER PRIMARY KEY,event TEXT UNIQUE NOT NULL,entity TEXT NOT NULL,operation TEXT NOT NULL,row_id TEXT NOT NULL) STRICT');
  for(const row of plan.initial.records)insert(db,entities.find(e=>e.name===row.entity),row);
  db.exec('COMMIT');
  async function check(origin,name,path,method,status,expected,body,auth=true){
   const headers=auth?{'x-acceptance-token':token}:{};
   if(body!==undefined)headers['content-type']='application/json';
   const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(2500)])});
   if(response.status!==status||response.headers.get('cache-control')!=='no-store'||response.headers.get('x-content-type-options')!=='nosniff'||!response.headers.get('content-security-policy')?.includes("default-src 'none'"))deny('RELATIONAL_HTTP_MISMATCH');
   const reader=response.body.getReader(),chunks=[];let size=0;
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>262144)deny('RELATIONAL_HTTP_LIMIT');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
   const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
   if(typeof expected==='string'){if(response.headers.get('content-type')!=='text/html; charset=utf-8'||raw!==expected)deny('RELATIONAL_HTTP_MISMATCH');}
   else if(response.headers.get('content-type')!=='application/json; charset=utf-8'||!same(JSON.parse(raw),expected))deny('RELATIONAL_HTTP_MISMATCH');
   checks.push({name,status,sha256:digest(raw)});
  }
  async function observe(origin,prefix,rows){
   for(const e of entities)await check(origin,prefix+'-'+e.name,'/api/records/'+e.name,'GET',200,{records:rows.filter(r=>r.entity===e.name)});
  }
  const first=plan.operations[0],route='/api/mutate';
  await withServer(db,plan,token,signal,async origin=>{
   await check(origin,'unauthenticated-read','/api/records/'+entities[0].name,'GET',403,{error:'DENIED'},undefined,false);
   await observe(origin,'initial',plan.initial.records);
   await check(origin,'unauthenticated-write',route,'POST',403,{error:'DENIED'},first,false);
   await check(origin,'unreviewed-write',route,'POST',403,{error:'UNREVIEWED'},{...first,event:first.event+'-unreviewed'});
   if(plan.operations.length>1)await check(origin,'out-of-order',route,'POST',409,{error:'OUT_OF_ORDER'},plan.operations[1]);
   await check(origin,'apply-1',route,'POST',200,{applied:true},first);
   await observe(origin,'state-1',plan.snapshots[0]);
  });
  db.close();db=open(path);
  await withServer(db,plan,token,signal,async origin=>{
   await observe(origin,'reopened',plan.snapshots[0]);
   await check(origin,'restart-replay',route,'POST',409,{error:'ALREADY_APPLIED'},first);
   for(let i=1;i<plan.operations.length;i++){
    await check(origin,'apply-'+(i+1),route,'POST',200,{applied:true},plan.operations[i]);
    await observe(origin,'state-'+(i+1),plan.snapshots[i]);
   }
   await check(origin,'unknown-entity','/api/records/!unknown','GET',404,{error:'NOT_FOUND'});
   await check(origin,'database-file-denied','/app.sqlite','GET',404,{error:'NOT_FOUND'});
   await check(origin,'generated-html','/','GET',200,html(plan,plan.snapshots.at(-1)));
  });
  db.close();db=new DatabaseSync(path,{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
  const rows=readRows(db,entities),events=ledger(db);
  if(!same(rows,plan.snapshots.at(-1))||!same(events,expectedLedger(plan.operations))||db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)deny('RELATIONAL_STATE_MISMATCH');
  return {checks,recordsHash:hash(rows),ledgerHash:hash(events),records:rows.length,operations:events.length,foreignKeyViolations:0};
 }finally{try{db?.close();}finally{rmSync(dir,{recursive:true,force:true});}}
}

export const RELATIONAL_PACKAGE_MAX_BYTES=1048576;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const runtimeDigests=()=>[
 {name:'relational-application-runtime.mjs',sha256:digest(readFileSync(new URL('./relational-application-runtime.mjs',import.meta.url)))},
 {name:'declarative-schema-engine.mjs',sha256:digest(readFileSync(new URL('./declarative-schema-engine.mjs',import.meta.url)))}
];
function requestFrom(plan){
 if(!exact(plan,['initial','operations','snapshots'])||!exact(plan.initial,['eventId','schema','records','ddl'])||!Array.isArray(plan.operations)||!int(plan.operations.length,1,4))deny('APP_PACKAGE_INVALID');
 const request={eventId:plan.initial.eventId,schema:plan.initial.schema,records:plan.initial.records,operations:plan.operations.map(o=>{
  if(!o||Object.getPrototypeOf(o)!==Object.prototype||!Object.hasOwn(o,'event'))deny('APP_PACKAGE_INVALID');
  const {event,...operation}=o;return operation;
 })};
 if(!same(compileRelationalApplication(request),plan))deny('APP_PACKAGE_SOURCE_MISMATCH');
 return request;
}
function filesForRelational(plan){
 return [
  {name:'application.json',content:JSON.stringify(requestFrom(plan))},
  {name:'schema.sql',content:plan.initial.ddl.map(sql=>sql+';\n').join('')},
  {name:'preview.html',content:html(plan,plan.snapshots.at(-1))}
 ];
}
function predictedEvidence(plan,reviewHash){
 const checks=[],entities=plan.initial.schema.entities;
 const add=(name,status,body)=>checks.push({name,status,sha256:digest(typeof body==='string'?body:JSON.stringify(body))});
 const observe=(prefix,rows)=>{for(const e of entities)add(prefix+'-'+e.name,200,{records:rows.filter(r=>r.entity===e.name)});};
 add('unauthenticated-read',403,{error:'DENIED'});
 observe('initial',plan.initial.records);
 add('unauthenticated-write',403,{error:'DENIED'});
 add('unreviewed-write',403,{error:'UNREVIEWED'});
 if(plan.operations.length>1)add('out-of-order',409,{error:'OUT_OF_ORDER'});
 add('apply-1',200,{applied:true});
 observe('state-1',plan.snapshots[0]);
 observe('reopened',plan.snapshots[0]);
 add('restart-replay',409,{error:'ALREADY_APPLIED'});
 for(let i=1;i<plan.operations.length;i++){add('apply-'+(i+1),200,{applied:true});observe('state-'+(i+1),plan.snapshots[i]);}
 add('unknown-entity',404,{error:'NOT_FOUND'});
 add('database-file-denied',404,{error:'NOT_FOUND'});
 const rows=plan.snapshots.at(-1),events=expectedLedger(plan.operations);
 add('generated-html',200,html(plan,rows));
 const body={schema:'eternyx-relational-app-receipt-v1',reviewHash,checks,recordsHash:hash(rows),ledgerHash:hash(events),records:rows.length,operations:events.length,foreignKeyViolations:0,externalActions:false};
 return {...body,resultHash:hash(body)};
}
function validateRelationalPackage(pkg){
 if(!exact(pkg,['schema','manifest','reviewHash','receipt','files','runtime','packageHash'])||pkg.schema!=='eternyx-relational-application-package-v1'||!hex(pkg.reviewHash)||!hex(pkg.packageHash))deny('APP_PACKAGE_INVALID');
 let encoded;try{encoded=JSON.stringify(pkg);}catch{deny('APP_PACKAGE_INVALID');}
 if(Buffer.byteLength(encoded)>RELATIONAL_PACKAGE_MAX_BYTES)deny('APP_PACKAGE_LIMIT');
 const m=pkg.manifest;
 if(!exact(m,['schema','scope','plan'])||m.schema!=='eternyx-relational-app-review-v1'||!exact(m.scope,['actor','tenant'])||!id(m.scope.actor)||!id(m.scope.tenant))deny('APP_PACKAGE_INVALID');
 const request=requestFrom(m.plan);
 if(hash(m)!==pkg.reviewHash||!same(pkg.files,filesForRelational(m.plan))||!same(pkg.runtime,runtimeDigests()))deny('APP_PACKAGE_SOURCE_MISMATCH');
 if(!same(pkg.receipt,predictedEvidence(m.plan,pkg.reviewHash)))deny('APP_PACKAGE_RECEIPT_INVALID');
 const {packageHash,...body}=pkg;
 if(hash(body)!==packageHash)deny('APP_PACKAGE_DIGEST_MISMATCH');
 return request;
}
export function verifyRelationalApplicationPackage(pkg){
 validateRelationalPackage(pkg);
 return {state:'evidence_consistent',packageHash:pkg.packageHash,reviewHash:pkg.reviewHash,resultHash:pkg.receipt.resultHash,files:pkg.files.map(f=>({name:f.name,bytes:Buffer.byteLength(f.content),sha256:digest(f.content)})),historicalExecutionAuthenticated:false};
}
export async function replayRelationalApplicationPackage(pkg,confirmation){
 validateRelationalPackage(pkg);
 if(confirmation!=='REPLAY '+pkg.packageHash)deny('APP_PACKAGE_APPROVAL_REQUIRED');
 const snapshot=structuredClone(pkg),request=validateRelationalPackage(snapshot),scope=snapshot.manifest.scope;
 const app=createRelationalApplicationRuntime({mode:'local-rehearsal',scope});
 const r=app.prepare(scope,request);
 if(r.reviewHash!==snapshot.reviewHash)deny('APP_PACKAGE_SOURCE_MISMATCH');
 const done=await app.execute(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
 if(done.state!=='completed'||!app.verify(scope,done.id,done.result))deny('APP_PACKAGE_REPLAY_FAILED');
 if(!same(done.result,snapshot.receipt))deny('APP_PACKAGE_REPLAY_MISMATCH');
 return {state:'reproduced',packageHash:snapshot.packageHash,receipt:done.result,externalActions:false};
}

export function createRelationalApplicationRuntime({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('RELATIONAL_RUNTIME_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))deny('INVALID_RELATIONAL_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let active=false,last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const guard=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('RELATIONAL_SCOPE_DENIED');};
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('RELATIONAL_RUN_DENIED');if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt)r.record.state='expired';return r;};
 const view=r=>structuredClone(r.record);
 function prepare(ctx,request){
  guard(ctx);const plan=compileRelationalApplication(request),manifest={schema:'eternyx-relational-app-review-v1',scope:{...owner},plan},reviewHash=hash(manifest);
  if(events.has(plan.initial.eventId)){const r=get(ctx,events.get(plan.initial.eventId));if(r.record.reviewHash!==reviewHash)deny('RELATIONAL_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('RELATIONAL_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(record.id,{record,controller:null});events.set(plan.initial.eventId,record.id);return structuredClone(record);
 }
 async function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('RELATIONAL_APPROVAL_REQUIRED');
  const r=get(ctx,approval.id),v=r.record;
  if(v.state!=='awaiting_review')deny('RELATIONAL_RUN_INACTIVE');
  if(approval.reviewHash!==v.reviewHash||approval.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('RELATIONAL_APPROVAL_REQUIRED');
  if(active)deny('RELATIONAL_BUSY');
  active=true;v.state='running';r.controller=new AbortController();
  try{
   const evidence=await rehearse(v.manifest.plan,AbortSignal.any([r.controller.signal,AbortSignal.timeout(45000)]));
   if(r.controller.signal.aborted){v.state='cancelled';return view(r);}
   const body={schema:'eternyx-relational-app-receipt-v1',reviewHash:v.reviewHash,...evidence,externalActions:false};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch(e){v.state=r.controller.signal.aborted?'cancelled':'failed';v.error=['RELATIONAL_STATE_MISMATCH','RELATIONAL_HTTP_MISMATCH','RELATIONAL_HTTP_LIMIT'].includes(e.message)?e.message:'RELATIONAL_ACCEPTANCE_FAILED';}
  finally{active=false;r.controller=null;}
  return view(r);
 }
 function cancel(ctx,id){const r=get(ctx,id),v=r.record;if(v.state==='awaiting_review')v.state='cancelled';else if(v.state==='running'){v.state='cancelling';r.controller.abort();}else if(v.state!=='cancelling')deny('RELATIONAL_RUN_INACTIVE');return view(r);}
 function verify(ctx,id,receipt){const v=get(ctx,id).record;if(v.state!=='completed'||!same(receipt,v.result))return false;const {resultHash,...body}=receipt;return resultHash===hash(body)&&body.reviewHash===v.reviewHash;}
 function exportPackage(ctx,request){
  if(!exact(request,['id','reviewHash','confirmation']))deny('APP_PACKAGE_INVALID');
  const v=get(ctx,request.id).record;
  if(v.state!=='completed'||!verify(ctx,v.id,v.result))deny('APP_PACKAGE_NOT_READY');
  if(request.reviewHash!==v.reviewHash||request.confirmation!=='EXPORT '+v.reviewHash)deny('APP_PACKAGE_APPROVAL_REQUIRED');
  const body={schema:'eternyx-relational-application-package-v1',manifest:v.manifest,reviewHash:v.reviewHash,receipt:v.result,files:filesForRelational(v.manifest.plan),runtime:runtimeDigests()};
  const pkg=structuredClone({...body,packageHash:hash(body)});
  validateRelationalPackage(pkg);return pkg;
 }
 return Object.freeze({prepare,execute,cancel,verify,exportPackage,inspect:(ctx,id)=>view(get(ctx,id)),status:ctx=>{guard(ctx);return {active,retained:runs.size};}});
}
