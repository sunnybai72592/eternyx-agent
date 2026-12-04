import {createHash,randomUUID} from 'node:crypto';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
// Canonical bounded JSON data; trusted in-process adapters only, not a sandbox.
function snapshot(value,maxBytes){
 let nodes=0,bytes=0;
 function charge(n){bytes+=n;if(bytes>maxBytes)deny('CONNECTOR_DATA_LIMIT');}
 function walk(v,depth){
  if(++nodes>4096||depth>16)deny('CONNECTOR_DATA_LIMIT');
  if(v===null||typeof v==='boolean'||Number.isSafeInteger(v)&&!Object.is(v,-0)){charge(24);return v;}
  if(typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')){charge(Buffer.byteLength(JSON.stringify(v)));return v;}
  if(Array.isArray(v)){
   if(v.length>256||Reflect.ownKeys(v).length!==v.length+1)deny('INVALID_CONNECTOR_DATA');
   charge(2+v.length);const a=[];
   for(let i=0;i<v.length;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!Object.hasOwn(d,'value'))deny('INVALID_CONNECTOR_DATA');a.push(walk(d.value,depth+1));}return a;
  }
  if(v&&Object.getPrototypeOf(v)===Object.prototype){
   const keys=Reflect.ownKeys(v);
   if(keys.length>128||keys.some(k=>!label(k)||['__proto__','constructor','prototype'].includes(k)))deny('INVALID_CONNECTOR_DATA');
   charge(2);const copy={};
   for(const k of keys.sort()){const d=Object.getOwnPropertyDescriptor(v,k);if(!d.enumerable||!Object.hasOwn(d,'value'))deny('INVALID_CONNECTOR_DATA');charge(k.length+4);copy[k]=walk(d.value,depth+1);}
   return copy;
  }
  deny('INVALID_CONNECTOR_DATA');
 }
 const result=walk(value,0);
 if(Buffer.byteLength(JSON.stringify(result))>maxBytes)deny('CONNECTOR_DATA_LIMIT');
 return result;
}
// A connector is installed by the trusted operator, not by request data.
// No network transport, credentials, external writes or arbitrary plugin loading.
export function createConnectorSDK({mode='locked',scope,connectors,permissions,clock=Date.now,maxReviews=32,maxCalls=16,maxBytes=65536}={}){
 if(mode!=='offline-rehearsal')deny('CONNECTOR_SDK_LOCKED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(connectors)||!int(connectors.length,1,8)||!Array.isArray(permissions)||!int(permissions.length,1,32)||typeof clock!=='function'||!int(maxReviews,1,64)||!int(maxCalls,1,32)||!int(maxBytes,1024,65536))deny('INVALID_CONNECTOR_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},registry=new Map(),allowed=new Set(),reviews=new Map(),events=new Map();
 let closed=false,calls=0,last=-1,executing=false;
 const key=(id,operation,resource)=>JSON.stringify([id,operation,resource]);
 for(const c of connectors){
  if(!exact(c,['id','operations'])||!label(c.id)||registry.has(c.id)||!Array.isArray(c.operations)||!int(c.operations.length,1,8))deny('INVALID_CONNECTOR_CONFIG');
  const ops=new Map();
  for(const o of c.operations){
   if(!exact(o,['id','read','verify','validate'])||!label(o.id)||ops.has(o.id)||!['read','verify','validate'].every(k=>typeof o[k]==='function'))deny('INVALID_CONNECTOR_CONFIG');
   ops.set(o.id,{read:o.read,verify:o.verify,validate:o.validate});
  }
  registry.set(c.id,ops);
 }
 for(const p of permissions){
  if(!exact(p,['connector','operation','resource'])||!label(p.resource)||!registry.get(p.connector)?.has(p.operation))deny('INVALID_CONNECTOR_PERMISSION');
  const k=key(p.connector,p.operation,p.resource);if(allowed.has(k))deny('INVALID_CONNECTOR_PERMISSION');allowed.add(k);
 }
 function ready(){if(closed)deny('CONNECTOR_SDK_CLOSED');if(executing)deny('CONNECTOR_SDK_BUSY');}
 function now(){const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 function checkScope(ctx){if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('CONNECTOR_SCOPE_DENIED');}
 function refresh(r){if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';}
 function lookup(ctx,id){checkScope(ctx);const r=reviews.get(id);if(!r)deny('CONNECTOR_REVIEW_DENIED');refresh(r);return r;}
 function prepare(ctx,req){
  ready();checkScope(ctx);
  if(!exact(req,['eventId','connector','operation','resource','input'])||![req.eventId,req.connector,req.operation,req.resource].every(label))deny('INVALID_CONNECTOR_REQUEST');
  const k=key(req.connector,req.operation,req.resource);
  if(!allowed.has(k))deny('CONNECTOR_PERMISSION_DENIED');
  const op=registry.get(req.connector).get(req.operation),input=snapshot(req.input,maxBytes);
  const manifest={schema:'eternyx-connector-review-v1',scope:{...owner},eventId:req.eventId,connector:req.connector,operation:req.operation,resource:req.resource,input};
  const reviewHash=hash(manifest);
  if(events.has(req.eventId)){const r=lookup(ctx,events.get(req.eventId));if(r.reviewHash!==reviewHash)deny('CONNECTOR_EVENT_CONFLICT');return structuredClone(r);}
  if(reviews.size>=maxReviews)deny('CONNECTOR_REVIEW_CAPACITY');
  const request={resource:req.resource,input:structuredClone(input)};
  executing=true;
  try{if(op.validate(request)!==true)deny('INVALID_CONNECTOR_INPUT');}finally{executing=false;}
  const createdAt=now(),r={id:randomUUID(),manifest,reviewHash,state:'awaiting_review',createdAt,expiresAt:createdAt+300000,result:null,error:null};
  reviews.set(r.id,r);events.set(req.eventId,r.id);return structuredClone(r);
 }
 function execute(ctx,approval){
  ready();
  if(!exact(approval,['id','reviewHash','confirmation']))deny('INVALID_CONNECTOR_APPROVAL');
  const r=lookup(ctx,approval.id),m=r.manifest;
  if(r.state!=='awaiting_review')deny('CONNECTOR_REVIEW_INACTIVE');
  if(approval.reviewHash!==r.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(m)!==r.reviewHash)deny('CONNECTOR_APPROVAL_REQUIRED');
  if(!allowed.has(key(m.connector,m.operation,m.resource)))deny('CONNECTOR_PERMISSION_DENIED');
  if(calls>=maxCalls)deny('CONNECTOR_CALL_BUDGET');
  const op=registry.get(m.connector).get(m.operation);
  const request=()=>({resource:m.resource,input:structuredClone(m.input)});
  calls++;r.state='running';executing=true;
  try{
   if(op.validate(request())!==true)deny('INVALID_CONNECTOR_INPUT');
   const output=snapshot(op.read(request()),maxBytes);
   if(op.verify(request(),structuredClone(output))!==true)deny('CONNECTOR_VERIFICATION_FAILED');
   const body={schema:'eternyx-connector-receipt-v1',reviewHash:r.reviewHash,connector:m.connector,operation:m.operation,resource:m.resource,output};
   r.result={...body,resultHash:hash(body)};r.state='completed';
  }catch{r.state='failed';r.error='CONNECTOR_OPERATION_FAILED';}
  finally{executing=false;}
  return structuredClone(r);
 }
 function revoke(ctx,permission){
  ready();checkScope(ctx);
  if(!exact(permission,['connector','operation','resource'])||!Object.values(permission).every(label))deny('INVALID_CONNECTOR_PERMISSION');
  const k=key(permission.connector,permission.operation,permission.resource);
  if(!allowed.delete(k))deny('CONNECTOR_PERMISSION_DENIED');
  for(const r of reviews.values()){const m=r.manifest;if(r.state==='awaiting_review'&&key(m.connector,m.operation,m.resource)===k)r.state='revoked';}
 }
 function cancel(ctx,id){ready();const r=lookup(ctx,id);if(r.state!=='awaiting_review')deny('CONNECTOR_REVIEW_INACTIVE');r.state='cancelled';return structuredClone(r);}
 return Object.freeze({prepare,execute,revoke,cancel,inspect:(ctx,id)=>{ready();return structuredClone(lookup(ctx,id));},catalog:ctx=>{ready();checkScope(ctx);return [...allowed].map(k=>{const [connector,operation,resource]=JSON.parse(k);return {connector,operation,resource,mode:'offline-read'};});},status:ctx=>{ready();checkScope(ctx);return {calls,maxCalls,reviews:reviews.size,maxReviews};},close:()=>{ready();closed=true;allowed.clear();reviews.clear();events.clear();}});
}
