import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(v)&&!['constructor','prototype','__proto__'].includes(v);
const scopeOK=v=>exact(v,['actor','tenant'])&&label(v.actor)&&label(v.tenant);
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const types=['label','text','integer','boolean'];
function schema(fields){
 if(!Array.isArray(fields)||fields.length>12)deny('INVALID_CONNECTOR_SCHEMA');
 const seen=new Set();
 return fields.map(f=>{
  if(!exact(f,['name','type'])||!label(f.name)||!types.includes(f.type)||seen.has(f.name))deny('INVALID_CONNECTOR_SCHEMA');
  seen.add(f.name);return {name:f.name,type:f.type};
 });
}
function record(value,fields){
 if(!exact(value,fields.map(f=>f.name)))deny('INVALID_CONNECTOR_DATA');
 const result={};
 for(const {name,type} of fields){
  const v=value[name];
  const ok=type==='label'?label(v):type==='text'?typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v)<=1024:type==='integer'?Number.isSafeInteger(v)&&!Object.is(v,-0):typeof v==='boolean';
  if(!ok)deny('INVALID_CONNECTOR_DATA');
  result[name]=v;
 }
 return result;
}
// Trusted in-process code only. A manifest is not a sandbox or proof that
// arbitrary adapter code is read-only. Never load connector code from a request.
export function createLocalConnectorHost({mode='locked',scope,connectors=[],clock=Date.now,maxRuns=32}={}){
 if(mode!=='local-rehearsal')deny('CONNECTOR_HOST_LOCKED');
 if(!scopeOK(scope)||!Array.isArray(connectors)||connectors.length>8||typeof clock!=='function'||!Number.isSafeInteger(maxRuns)||maxRuns<1||maxRuns>64)deny('INVALID_CONNECTOR_CONFIG');
 const owner=structuredClone(scope),registry=new Map(),runs=new Map(),events=new Map();
 let last=-1,closed=false;
 for(const c of connectors){
  if(!exact(c,['manifest','invoke','verify'])||typeof c.invoke!=='function'||typeof c.verify!=='function')deny('INVALID_CONNECTOR');
  const m=c.manifest;
  if(!exact(m,['id','version','scope','mode','input','output'])||!label(m.id)||!label(m.version)||m.mode!=='local-read-only'||!scopeOK(m.scope)||!isDeepStrictEqual(m.scope,owner)||registry.has(m.id))deny('INVALID_CONNECTOR_MANIFEST');
  const manifest={id:m.id,version:m.version,scope:structuredClone(owner),mode:m.mode,input:schema(m.input),output:schema(m.output)};
  registry.set(m.id,{manifest,invoke:c.invoke,verify:c.verify,revoked:false});
 }
 const open=()=>{if(closed)deny('CONNECTOR_HOST_CLOSED');};
 function now(){const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-300000)deny('INVALID_CLOCK');last=t;return t;}
 const view=r=>structuredClone(r);
 function refresh(r,t){if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';}
 function prepare(req){
  open();
  if(!exact(req,['eventId','connectorId','input'])||!label(req.eventId)||!label(req.connectorId))deny('INVALID_CONNECTOR_REQUEST');
  const c=registry.get(req.connectorId);if(!c||c.revoked)deny('CONNECTOR_DENIED');
  const input=record(req.input,c.manifest.input),manifest={schema:'eternyx-connector-review-v1',eventId:req.eventId,connector:structuredClone(c.manifest),input};
  const reviewHash=digest(manifest),t=now();
  if(events.has(req.eventId)){const r=runs.get(events.get(req.eventId));if(r.reviewHash!==reviewHash)deny('CONNECTOR_EVENT_CONFLICT');refresh(r,t);return view(r);}
  if(runs.size>=maxRuns)deny('CONNECTOR_CAPACITY');
  const r={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null,error:null};
  runs.set(r.id,r);events.set(req.eventId,r.id);return view(r);
 }
 function lookup(id){open();const r=runs.get(id);if(!r)deny('CONNECTOR_RUN_DENIED');refresh(r,now());return r;}
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('INVALID_CONNECTOR_APPROVAL');
  const r=lookup(req.id),c=registry.get(r.manifest.connector.id);
  if(r.state!=='awaiting_review'||!c||c.revoked)deny('CONNECTOR_RUN_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash||digest(r.manifest)!==r.reviewHash)deny('CONNECTOR_APPROVAL_REQUIRED');
  r.state='running';
  try{
   const raw=c.invoke(structuredClone(r.manifest.input));
   // Async adapters are not supported. Observe a rejected native promise to
   // avoid unhandled rejection; its side effects cannot be cancelled here.
   if(raw instanceof Promise){raw.catch(()=>{});deny('ASYNC_CONNECTOR_UNSUPPORTED');}
   const output=record(raw,c.manifest.output);
   const verdict=c.verify(structuredClone(r.manifest.input),structuredClone(output));
   if(verdict instanceof Promise){verdict.catch(()=>{});deny('ASYNC_CONNECTOR_UNSUPPORTED');}
   if(verdict!==true)deny('CONNECTOR_VERIFICATION_FAILED');
   if(closed||c.revoked||now()>=r.expiresAt)deny('CONNECTOR_AUTHORITY_ENDED');
   const body={schema:'eternyx-connector-receipt-v1',reviewHash:r.reviewHash,connectorId:c.manifest.id,version:c.manifest.version,output};
   r.result={...body,resultHash:digest(body)};r.state='completed';
  }catch{r.state='failed';r.error='LOCAL_CONNECTOR_FAILED';}
  return view(r);
 }
 function cancel(id){const r=lookup(id);if(r.state!=='awaiting_review')deny('CONNECTOR_RUN_INACTIVE');r.state='cancelled';return view(r);}
 function revoke(id){open();const c=registry.get(id);if(!c)deny('CONNECTOR_DENIED');c.revoked=true;for(const r of runs.values())if(r.manifest.connector.id===id&&r.state==='awaiting_review')r.state='revoked';}
 function close(){if(!closed){closed=true;for(const r of runs.values())if(r.state==='awaiting_review')r.state='cancelled';}}
 return Object.freeze({prepare,execute,cancel,revoke,close,inspect:id=>view(lookup(id)),catalog:()=>{open();return [...registry.values()].map(c=>({...structuredClone(c.manifest),revoked:c.revoked}));}});
}
