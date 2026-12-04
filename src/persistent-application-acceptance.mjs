import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual as same} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const text=(v,max)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&v.trim().length>0&&Buffer.byteLength(v)<=max;
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const digest=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>digest(JSON.stringify(v));
const template=readFileSync(new URL('./persistent-app-server.mjs',import.meta.url),'utf8');
function plan(request){
 if(!exact(request,['eventId','spec','mutation'])||!label(request.eventId))deny('INVALID_PERSISTENT_APP');
 const {spec,mutation}=request;
 if(!exact(spec,['title','items'])||!text(spec.title,120)||!Array.isArray(spec.items)||!int(spec.items.length,1,32)||!exact(mutation,['id','quantity'])||!label(mutation.id)||!int(mutation.quantity,0,1000000))deny('INVALID_PERSISTENT_APP');
 const ids=new Set(),items=[];
 for(const i of spec.items){
  if(!exact(i,['id','label','quantity'])||!label(i.id)||ids.has(i.id)||!text(i.label,200)||!int(i.quantity,0,1000000))deny('INVALID_PERSISTENT_APP');
  ids.add(i.id);items.push({id:i.id,label:i.label,quantity:i.quantity});
 }
 if(!ids.has(mutation.id)||items.find(i=>i.id===mutation.id).quantity===mutation.quantity)deny('INVALID_PERSISTENT_APP');
 return {spec:{title:spec.title,items},mutation:{event:request.eventId,id:mutation.id,quantity:mutation.quantity,expectedRevision:1}};
}

const domainTemplates=Object.freeze({
 inventory:Object.freeze({max:1000000,caption:'Inventory',label:'Item',measure:'Quantity'}),
 'task-progress':Object.freeze({max:100,caption:'Task progress',label:'Task',measure:'Progress (%)'}),
 'service-capacity':Object.freeze({max:1000,caption:'Service capacity',label:'Service',measure:'Available slots'})
});
function templateFor(spec){
 if(!Object.hasOwn(spec,'template'))return 'inventory';
 if(typeof spec.template!=='string'||!Object.hasOwn(domainTemplates,spec.template))deny('INVALID_CRUD_APP');
 return spec.template;
}
function expectedSummary(kind,rows){
 const sum=rows.reduce((n,r)=>n+r.quantity,0);
 return kind==='task-progress'?{template:kind,records:rows.length,completed:rows.filter(r=>r.quantity===100).length,averageBasisPoints:rows.length?Math.floor(sum*100/rows.length):0}:kind==='service-capacity'?{template:kind,records:rows.length,totalSlots:sum,unavailable:rows.filter(r=>r.quantity===0).length}:{template:kind,records:rows.length,totalQuantity:sum,outOfStock:rows.filter(r=>r.quantity===0).length};
}

// A reviewed batch is limited to four operations. Simulate each state before
// admitting the review; the actual database independently enforces revisions.
function crudPlan(request){
 if(!exact(request,['eventId','spec','operations'])||!label(request.eventId)||!Array.isArray(request.operations)||!int(request.operations.length,1,4))deny('INVALID_CRUD_APP');
 const {spec}=request;
 if((!exact(spec,['title','items'])&&!exact(spec,['title','items','template']))||!text(spec.title,120)||!Array.isArray(spec.items)||!int(spec.items.length,0,32))deny('INVALID_CRUD_APP');
 const kind=templateFor(spec),maximum=domainTemplates[kind].max;
 const state=new Map(),items=[];
 for(const i of spec.items){
  if(!exact(i,['id','label','quantity'])||!label(i.id)||state.has(i.id)||!text(i.label,200)||!int(i.quantity,0,maximum))deny('INVALID_CRUD_APP');
  const row={id:i.id,label:i.label,quantity:i.quantity};items.push(row);state.set(i.id,{...row,revision:1});
 }
 const operations=[];
 for(let n=0;n<request.operations.length;n++){
  const o=request.operations[n],kind=o?.operation;
  const keys=kind==='create'?['operation','id','label','quantity']:kind==='update'?['operation','id','label','quantity','expectedRevision']:kind==='delete'?['operation','id','expectedRevision']:null;
  if(!keys||!exact(o,keys)||!label(o.id))deny('INVALID_CRUD_APP');
  if(kind!=='delete'&&(!text(o.label,200)||!int(o.quantity,0,maximum)))deny('INVALID_CRUD_APP');
  const old=state.get(o.id);
  if(kind==='create'){
   if(old||state.size>=32)deny('INVALID_CRUD_APP');
   state.set(o.id,{id:o.id,label:o.label,quantity:o.quantity,revision:1});
  }else{
   if(!old||o.expectedRevision!==old.revision)deny('INVALID_CRUD_APP');
   if(kind==='update')state.set(o.id,{id:o.id,label:o.label,quantity:o.quantity,revision:old.revision+1});
   else state.delete(o.id);
  }
  operations.push({event:request.eventId+'-'+(n+1),...Object.fromEntries(keys.map(k=>[k,o[k]]))});
 }
 return {spec:{title:spec.title,items,...(Object.hasOwn(spec,'template')?{template:kind}:{})},operations};
}

const filesFor=p=>({'server.mjs':template,'spec.json':JSON.stringify(p)});
const artifacts=files=>Object.entries(files).map(([name,body])=>({name,bytes:Buffer.byteLength(body),sha256:digest(body)}));
async function withServer(dir,signal,fn){
 if(signal.aborted)deny('APP_CANCELLED');
 const child=spawn(process.execPath,['--max-old-space-size=32',join(dir,'server.mjs')],{cwd:dir,env:{},shell:false,stdio:['ignore','pipe','pipe'],windowsHide:true});
 const closed=new Promise(resolve=>child.once('close',resolve));let timer;
 const abort=()=>child.kill('SIGKILL');
 signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
 let stderr=0;child.stderr.on('data',c=>{stderr+=c.length;if(stderr>16384)abort();});
 try{
  const port=await new Promise((resolve,reject)=>{
   let raw='',done=false,total=0;
   const finish=(e,v)=>{if(done)return;done=true;clearTimeout(timer);if(e)reject(Error(e));else resolve(v);};
   timer=setTimeout(()=>finish('APP_START_TIMEOUT'),5000);
   child.once('error',()=>finish('APP_START_FAILED'));child.once('close',()=>finish('APP_START_FAILED'));
   child.stdout.on('data',c=>{
    total+=c.length;if(total>1024){abort();finish('APP_START_FAILED');return;}
    if(done)return;raw+=c.toString('utf8');if(!raw.includes('\n'))return;
    try{const v=JSON.parse(raw.trim());if(!exact(v,['port'])||!int(v.port,1,65535))deny('APP_START_FAILED');finish(null,v.port);}catch{finish('APP_START_FAILED');}
   });
  });
  return await fn('http://127.0.0.1:'+port);
 }finally{clearTimeout(timer);signal.removeEventListener('abort',abort);abort();await closed;}
}
async function rehearse(p,signal){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-persistent-app-'));
 const token=randomBytes(32).toString('hex'),checks=[];
 try{
  const files={...filesFor(p),'run-token':token};
  for(const [name,body] of Object.entries(files)){const path=join(dir,name);writeFileSync(path,body,{flag:'wx',mode:0o600});if(!readFileSync(path).equals(Buffer.from(body)))deny('APP_BUILD_MISMATCH');}
  const initial=p.spec.items.map(i=>({...i,revision:1})).sort((a,b)=>a.id<b.id?-1:1);
  const final=initial.map(i=>i.id===p.mutation.id?{...i,quantity:p.mutation.quantity,revision:2}:i);
  const request=async(origin,name,path,method,status,expected,body,authenticated=true)=>{
   const headers=authenticated?{'x-acceptance-token':token}:{};
   if(body!==undefined)headers['content-type']='application/json';
   const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(2500)])});
   if(response.status!==status||response.headers.get('x-content-type-options')!=='nosniff'||response.headers.get('cache-control')!=='no-store'||!response.headers.get('content-security-policy')?.includes("default-src 'none'"))deny('APP_HTTP_MISMATCH');
   const reader=response.body.getReader(),parts=[];let size=0;
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)deny('APP_HTTP_LIMIT');parts.push(value);}}finally{await reader.cancel().catch(()=>{});}
   const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
   if(typeof expected==='function'){if(!expected(raw)||response.headers.get('content-type')!=='text/html; charset=utf-8')deny('APP_HTTP_MISMATCH');}
   else if(response.headers.get('content-type')!=='application/json; charset=utf-8'||!same(JSON.parse(raw),expected))deny('APP_HTTP_MISMATCH');
   checks.push({name,status,sha256:digest(raw)});
  };
  await withServer(dir,signal,async origin=>{
   await request(origin,'unauthenticated-read','/api/items','GET',403,{error:'DENIED'},undefined,false);
   await request(origin,'initial-state','/api/items','GET',200,{items:initial});
   await request(origin,'unreviewed-update','/api/update','POST',403,{error:'UNREVIEWED'},{...p.mutation,quantity:p.mutation.quantity===0?1:0});
   await request(origin,'unauthenticated-update','/api/update','POST',403,{error:'DENIED'},p.mutation,false);
   await request(origin,'approved-update','/api/update','POST',200,{applied:true},p.mutation);
   await request(origin,'same-process-replay','/api/update','POST',409,{error:'ALREADY_APPLIED'},p.mutation);
   await request(origin,'updated-state','/api/items','GET',200,{items:final});
  });
  await withServer(dir,signal,async origin=>{
   await request(origin,'restart-state','/api/items','GET',200,{items:final});
   await request(origin,'restart-replay','/api/update','POST',409,{error:'ALREADY_APPLIED'},p.mutation);
   await request(origin,'database-file-denied','/inventory.db','GET',404,{error:'NOT_FOUND'});
   const esc=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
   const updated=final.find(i=>i.id===p.mutation.id);
   await request(origin,'rendered-updated-state','/','GET',200,raw=>raw.includes('<h1>'+esc(p.spec.title)+'</h1>')&&raw.includes('<td>'+esc(updated.id)+'</td><td>'+esc(updated.label)+'</td><td>'+updated.quantity+'</td><td>2</td>'));
  });
  // Independent parent-side database read after both child processes terminate.
  const db=new DatabaseSync(join(dir,'inventory.db'),{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try{
   const rows=db.prepare('SELECT id,label,quantity,revision FROM items ORDER BY id').all().map(x=>({...x}));
   const applied=db.prepare('SELECT event,id,quantity FROM applied').all().map(x=>({...x}));
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||!same(rows,final)||!same(applied,[{event:p.mutation.event,id:p.mutation.id,quantity:p.mutation.quantity}]))deny('APP_DB_MISMATCH');
   checks.push({name:'independent-database-verification',status:200,sha256:hash({rows,applied})});
  }finally{db.close();}
  return checks;
 }finally{rmSync(dir,{recursive:true,force:true});}
}

async function rehearseCrud(p,signal){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-crud-app-')),token=randomBytes(32).toString('hex'),checks=[];
 const state=new Map(p.spec.items.map(i=>[i.id,{...i,revision:1}]));
 const rows=()=>[...state.values()].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 const expectedEvents=[];
 try{
  for(const [name,body] of Object.entries({...filesFor(p),'run-token':token})){
   const path=join(dir,name);writeFileSync(path,body,{flag:'wx',mode:0o600});
   if(!readFileSync(path).equals(Buffer.from(body)))deny('APP_BUILD_MISMATCH');
  }
  async function check(origin,name,path,method,status,expected,body,authorized=true){
   const headers=authorized?{'x-acceptance-token':token}:{};
   if(body!==undefined)headers['content-type']='application/json';
   const res=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(2500)])});
   if(res.status!==status||res.headers.get('cache-control')!=='no-store'||res.headers.get('x-content-type-options')!=='nosniff'||!res.headers.get('content-security-policy')?.includes("default-src 'none'"))deny('APP_HTTP_MISMATCH');
   const reader=res.body.getReader(),parts=[];let size=0;
   try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)deny('APP_HTTP_LIMIT');parts.push(value);}}
   finally{await reader.cancel().catch(()=>{});}
   const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
   if(typeof expected==='function'){
    if(res.headers.get('content-type')!=='text/html; charset=utf-8'||!expected(raw))deny('APP_HTTP_MISMATCH');
   }else if(res.headers.get('content-type')!=='application/json; charset=utf-8'||!same(JSON.parse(raw),expected))deny('APP_HTTP_MISMATCH');
   checks.push({name,status,sha256:digest(raw)});
  }
  async function apply(origin,op,index){
   await check(origin,'apply-'+(index+1),'/api/crud','POST',200,{applied:true},op);
   if(op.operation==='delete')state.delete(op.id);
   else state.set(op.id,{id:op.id,label:op.label,quantity:op.quantity,revision:op.operation==='create'?1:op.expectedRevision+1});
   expectedEvents.push({sequence:index+1,event:op.event,operation:op.operation,id:op.id});
   await check(origin,'state-'+(index+1),'/api/items','GET',200,{items:rows()});
  }
  await withServer(dir,signal,async origin=>{
   await check(origin,'unauthenticated-read','/api/items','GET',403,{error:'DENIED'},undefined,false);
   await check(origin,'initial-state','/api/items','GET',200,{items:rows()});
   const first=p.operations[0];
   await check(origin,'unauthenticated-write','/api/crud','POST',403,{error:'DENIED'},first,false);
   await check(origin,'unreviewed-write','/api/crud','POST',403,{error:'UNREVIEWED'},{...first,id:first.id+'-other'});
   if(p.operations.length>1)await check(origin,'out-of-order','/api/crud','POST',409,{error:'OUT_OF_ORDER'},p.operations[1]);
   await apply(origin,first,0);
   await check(origin,'same-process-replay','/api/crud','POST',409,{error:'ALREADY_APPLIED'},first);
  });
  await withServer(dir,signal,async origin=>{
   await check(origin,'restart-state','/api/items','GET',200,{items:rows()});
   await check(origin,'restart-replay','/api/crud','POST',409,{error:'ALREADY_APPLIED'},p.operations[0]);
   for(let i=1;i<p.operations.length;i++)await apply(origin,p.operations[i],i);
   await check(origin,'legacy-write-denied','/api/update','POST',404,{error:'NOT_FOUND'},p.operations[0]);
   await check(origin,'database-file-denied','/inventory.db','GET',404,{error:'NOT_FOUND'});
   const escape=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
   const expectedRows=rows().map(i=>'<tr><td>'+escape(i.id)+'</td><td>'+escape(i.label)+'</td><td>'+i.quantity+'</td><td>'+i.revision+'</td></tr>').join('');
   const kind=templateFor(p.spec),domain=domainTemplates[kind];
   await check(origin,'final-rendered-state','/','GET',200,raw=>raw.includes('<h1>'+escape(p.spec.title)+'</h1>')&&raw.includes('<tbody>'+expectedRows+'</tbody>')&&raw.includes('<caption>'+domain.caption+'</caption>')&&raw.includes('<th>'+domain.measure+'</th>'));
   if(Object.hasOwn(p.spec,'template'))await check(origin,'domain-summary','/api/summary','GET',200,expectedSummary(kind,rows()));
  });
  const db=new DatabaseSync(join(dir,'inventory.db'),{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try{
   const actual=db.prepare('SELECT id,label,quantity,revision FROM items ORDER BY id').all().map(x=>({...x}));
   const events=db.prepare('SELECT sequence,event,operation,id FROM crud_events ORDER BY sequence').all().map(x=>({...x}));
   if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||!same(actual,rows())||!same(events,expectedEvents)||db.prepare('SELECT count(*) AS n FROM applied').get().n!==0)deny('APP_DB_MISMATCH');
   checks.push({name:'independent-crud-ledger',status:200,sha256:hash({rows:actual,events})});
  }finally{db.close();}
  return checks;
 }finally{rmSync(dir,{recursive:true,force:true});}
}

export function createPersistentApplicationAcceptance(options={}){return createAcceptance(options,false);}
export function createCrudApplicationAcceptance(options={}){return createAcceptance(options,true);}
function createAcceptance({mode='locked',scope,clock=Date.now,maxRuns=8}={},crud){
 if(mode!=='local-rehearsal')deny('PERSISTENT_APP_LOCKED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))deny('INVALID_APP_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let active=false,last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const guard=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('APP_SCOPE_DENIED');};
 const view=r=>structuredClone(r.record);
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('APP_RUN_DENIED');if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt)r.record.state='expired';return r;};
 function prepare(ctx,request){
  guard(ctx);const p=crud?crudPlan(request):plan(request),manifest={schema:crud?'eternyx-crud-app-review-v1':'eternyx-persistent-app-review-v1',scope:{...owner},plan:p,artifacts:artifacts(filesFor(p))},reviewHash=hash(manifest);
  if(events.has(request.eventId)){const r=get(ctx,events.get(request.eventId));if(r.record.reviewHash!==reviewHash)deny('APP_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('APP_CAPACITY');
  const t=now(),record={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(record.id,{record,controller:null});events.set(request.eventId,record.id);return structuredClone(record);
 }
 async function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('INVALID_APP_APPROVAL');
  const r=get(ctx,approval.id),v=r.record;
  if(v.state!=='awaiting_review')deny('APP_RUN_INACTIVE');
  if(approval.reviewHash!==v.reviewHash||approval.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('APP_APPROVAL_REQUIRED');
  if(active)deny('APP_BUSY');
  if(!same(v.manifest.artifacts,artifacts(filesFor(v.manifest.plan))))deny('APP_BUILD_MISMATCH');
  active=true;v.state='running';r.controller=new AbortController();
  try{
   const checks=await (crud?rehearseCrud:rehearse)(v.manifest.plan,AbortSignal.any([r.controller.signal,AbortSignal.timeout(45000)]));
   if(r.controller.signal.aborted){v.state='cancelled';return view(r);}
   const body={schema:crud?'eternyx-crud-app-receipt-v1':'eternyx-persistent-app-receipt-v1',reviewHash:v.reviewHash,artifacts:v.manifest.artifacts,checks,externalActions:false};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch(e){v.state=r.controller.signal.aborted?'cancelled':'failed';v.error=['APP_START_TIMEOUT','APP_START_FAILED','APP_HTTP_MISMATCH','APP_HTTP_LIMIT','APP_DB_MISMATCH','APP_BUILD_MISMATCH'].includes(e.message)?e.message:'APP_ACCEPTANCE_FAILED';}
  finally{active=false;r.controller=null;}
  return view(r);
 }
 function cancel(ctx,id){const r=get(ctx,id),v=r.record;if(v.state==='awaiting_review')v.state='cancelled';else if(v.state==='running'){v.state='cancelling';r.controller.abort();}else if(v.state!=='cancelling')deny('APP_RUN_INACTIVE');return view(r);}
 function verify(ctx,id,receipt){const v=get(ctx,id).record;if(v.state!=='completed'||!same(receipt,v.result))return false;const {resultHash,...body}=receipt;return resultHash===hash(body)&&same(artifacts(filesFor(v.manifest.plan)),body.artifacts);}
 return Object.freeze({prepare,execute,cancel,verify,inspect:(ctx,id)=>view(get(ctx,id)),status:ctx=>{guard(ctx);return {active,retained:runs.size};}});
}
