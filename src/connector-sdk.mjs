import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(v)&&!['__proto__','constructor','prototype'].includes(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scalar=v=>v===null||typeof v==='boolean'||Number.isSafeInteger(v)||(typeof v==='string'&&Buffer.byteLength(v)<=512);
const unique=(v,max)=>Array.isArray(v)&&v.length>=1&&v.length<=max&&v.every(label)&&new Set(v).size===v.length;
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
function jsonCopy(v,max){
 let copy,encoded;
 try{copy=structuredClone(v);encoded=JSON.stringify(copy);}catch{deny('CONNECTOR_INVALID_JSON');}
 if(typeof encoded!=='string'||Buffer.byteLength(encoded)>max)deny('CONNECTOR_INPUT_LIMIT');
 const decoded=JSON.parse(encoded);
 if(!isDeepStrictEqual(copy,decoded))deny('CONNECTOR_INVALID_JSON');
 return decoded;
}
// A connector is declarative data, never arbitrary executable adapter code.
function normalize(input){
 const d=jsonCopy(input,262144);
 if(!exact(d,['id','revision','scope','fields','operations','records'])||!label(d.id)||!label(d.revision)||!scopeOK(d.scope)||!unique(d.fields,16)||!Array.isArray(d.operations)||d.operations.length<1||d.operations.length>8||!Array.isArray(d.records)||d.records.length>128)deny('CONNECTOR_INVALID_DEFINITION');
 const ops=new Set(),ids=new Set();
 for(const o of d.operations){
  if(!exact(o,['id','fields','resourceIds'])||!label(o.id)||ops.has(o.id)||!unique(o.fields,16)||!o.fields.every(f=>d.fields.includes(f))||!unique(o.resourceIds,128))deny('CONNECTOR_INVALID_OPERATION');
  ops.add(o.id);
 }
 for(const r of d.records){
  if(!exact(r,['id','values'])||!label(r.id)||ids.has(r.id)||!exact(r.values,d.fields)||!Object.values(r.values).every(scalar))deny('CONNECTOR_INVALID_RECORD');
  ids.add(r.id);
 }
 if(d.operations.some(o=>o.resourceIds.some(id=>!ids.has(id))))deny('CONNECTOR_UNKNOWN_RESOURCE');
 return d;
}
const same=(a,b)=>a.actor===b.actor&&a.tenant===b.tenant;
function outputFor(d,m){
 const op=d.operations.find(o=>o.id===m.operationId);
 if(!op||!op.resourceIds.includes(m.resourceId))deny('CONNECTOR_RESOURCE_DENIED');
 const r=d.records.find(r=>r.id===m.resourceId);
 return {resourceId:r.id,values:Object.fromEntries(op.fields.map(f=>[f,r.values[f]]))};
}
// Trusted operator registers a scoped, immutable snapshot. No network, filesystem,
// subprocess, executable callbacks, credentials, or remote mutation interface.
export function createConnectorRegistry({mode='locked',scope,clock=Date.now,maxRuns=32}={}){
 if(mode!=='offline-rehearsal')deny('CONNECTOR_LOCKED');
 if(!scopeOK(scope)||typeof clock!=='function'||!integer(maxRuns,1,64))deny('CONNECTOR_INVALID_CONFIG');
 const owner=structuredClone(scope),definitions=new Map(),runs=new Map(),events=new Map();
 let last=-1;
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('CONNECTOR_INVALID_CLOCK');last=t;return t;}
 function register(input){
  const d=normalize(input);
  if(!same(owner,d.scope))deny('CONNECTOR_SCOPE_DENIED');
  if(definitions.has(d.id))deny('CONNECTOR_ALREADY_REGISTERED');
  if(definitions.size>=8)deny('CONNECTOR_CAPACITY');
  definitions.set(d.id,{data:d,hash:digest(d),revoked:false});
  return catalog().find(c=>c.id===d.id);
 }
 function catalog(){return [...definitions.values()].map(({data:d,hash,revoked})=>({id:d.id,revision:d.revision,snapshotHash:hash,state:revoked?'revoked':'available',operations:d.operations.map(o=>({id:o.id,fields:[...o.fields]})),mode:'offline-read-only'}));}
 function get(id){const r=runs.get(id);if(!r)deny('CONNECTOR_RUN_DENIED');
  const t=now();if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';return r;}
 function prepare(input){
  const req=jsonCopy(input,4096);
  if(!exact(req,['eventId','connectorId','operationId','resourceId'])||!Object.values(req).every(label))deny('CONNECTOR_INVALID_REQUEST');
  const entry=definitions.get(req.connectorId);
  if(!entry||entry.revoked)deny('CONNECTOR_UNAVAILABLE');
  const d=entry.data;
  outputFor(d,req); // authorize exact resource before review; do not return values.
  const manifest={schema:'eternyx-connector-review-v1',scope:owner,...req,revision:d.revision,snapshotHash:entry.hash,externalActions:false};
  const reviewHash=digest(manifest);
  if(events.has(req.eventId)){const r=get(events.get(req.eventId));if(r.reviewHash!==reviewHash)deny('CONNECTOR_EVENT_CONFLICT');return structuredClone(r);}
  if(runs.size>=maxRuns)deny('CONNECTOR_RUN_CAPACITY');
  const t=now(),r={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};
  runs.set(r.id,r);events.set(req.eventId,r.id);return structuredClone(r);
 }
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('CONNECTOR_INVALID_APPROVAL');
  const r=get(req.id),entry=definitions.get(r.manifest.connectorId);
  if(r.state!=='awaiting_review'||!entry||entry.revoked)deny('CONNECTOR_RUN_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash||digest(r.manifest)!==r.reviewHash||entry.hash!==r.manifest.snapshotHash)deny('CONNECTOR_APPROVAL_REQUIRED');
  r.state='running';
  try{
   const body={schema:'eternyx-connector-receipt-v1',reviewHash:r.reviewHash,snapshotHash:entry.hash,output:outputFor(entry.data,r.manifest),externalActions:false,networkUsed:false};
   r.result={...body,resultHash:digest(body)};r.state='completed';
  }catch{r.result=null;r.state='failed';}
  return structuredClone(r);
 }
 function revoke(id){
  const e=definitions.get(id);if(!e)deny('CONNECTOR_UNAVAILABLE');
  e.revoked=true;
  for(const r of runs.values())if(r.manifest.connectorId===id&&r.state==='awaiting_review')r.state='revoked';
  return catalog().find(c=>c.id===id);
 }
 function cancel(id){const r=get(id);if(r.state!=='awaiting_review')deny('CONNECTOR_RUN_INACTIVE');r.state='cancelled';return structuredClone(r);}
 function verifyReceipt(id,receipt){
  const r=get(id),e=definitions.get(r.manifest.connectorId);
  if(r.state!=='completed'||!e)return false;
  const body={schema:'eternyx-connector-receipt-v1',reviewHash:r.reviewHash,snapshotHash:e.hash,output:outputFor(e.data,r.manifest),externalActions:false,networkUsed:false};
  return isDeepStrictEqual(receipt,{...body,resultHash:digest(body)});
 }
 return Object.freeze({register,catalog,prepare,execute,revoke,cancel,inspect:id=>structuredClone(get(id)),verifyReceipt});
}
