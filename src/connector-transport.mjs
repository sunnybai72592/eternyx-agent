import {createHash,randomUUID} from 'node:crypto';
import {createGuardedContext,createContextScreener,WITHHELD_MARKER} from './guarded-context.mjs';
import {isDeepStrictEqual} from 'node:util';

// The boundary this module owns.
//
// The response of an external origin is outside the trust root the moment it
// arrives, and only its screened rendering may be shown to a model.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'connector.response',
  kind: 'connector response',
  screening: 'guarded-context',
  delegates: null,
  note: 'A connector response is screened before it becomes model context.'
});


const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v)&&!['__proto__','constructor','prototype'].includes(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scopeOK=s=>exact(s,['actor','tenant'])&&label(s.actor)&&label(s.tenant);
const MAX_BODY=262144;

// Real connector transport. The earlier connector modules were metadata only:
// the registry described operations but no code ever left the process. This
// module performs the call, and it does so under the same rules as everything
// else: an allowlisted origin, an allowlisted path, a verified principal, an
// explicit review before a write, and a recorded receipt.
//
// Egress is denied by default. A connector exists only because an operator
// registered its origin, and a request exists only because it matched a
// registered path on that origin.
export function createConnectorTransport({mode='locked',origins,clock=Date.now,audit,authority,fetchImpl,timeoutMs=5000,maxBytes=262144,context=null}={}){
 if(mode!=='loopback-rehearsal')deny('CONNECTOR_TRANSPORT_LOCKED');
 if(!Array.isArray(origins)||origins.length<1||origins.length>8)deny('CONNECTOR_INVALID_CONFIG');
 if(typeof clock!=='function'||!integer(timeoutMs,100,30000)||!integer(maxBytes,1024,MAX_BODY))deny('CONNECTOR_INVALID_CONFIG');
 if(audit!==undefined&&typeof audit.append!=='function')deny('CONNECTOR_INVALID_CONFIG');
 if(authority===undefined||typeof authority.verify!=='function')deny('CONNECTOR_IDENTITY_REQUIRED');
 if(typeof fetchImpl!=='function')deny('CONNECTOR_INVALID_CONFIG');
 // The response of an external origin is outside the trust root, so it is
 // screened before it can be placed in a model's context. The receipt keeps
 // the verified bytes for the operator, who is inside the trust root, and the
 // receipt also carries the screened rendering that a model may be given.
 if(context===null)context=createContextScreener(createGuardedContext());
 if(typeof context.screen!=='function')deny('CONNECTOR_INVALID_CONFIG');
 const connectors=new Map(),runs=new Map(),events=new Map(),receipts=new Map(),bodies=new Map();
 let last=-1;
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('CONNECTOR_INVALID_CLOCK');last=t;return t;}
 // Only loopback origins are permitted in rehearsal mode. A public origin is
 // refused outright rather than being downgraded to a warning.
 for(const o of origins){
  if(!exact(o,['id','origin','paths'])||!label(o.id)||connectors.has(o.id))deny('CONNECTOR_INVALID_CONFIG');
  const url=new URL(o.origin);
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname))deny('CONNECTOR_ORIGIN_DENIED');
  if(!Array.isArray(o.paths)||o.paths.length<1||o.paths.length>32||!o.paths.every(p=>typeof p==='string'&&p.startsWith('/')&&p.length<=200&&!p.includes('..')))deny('CONNECTOR_INVALID_CONFIG');
  connectors.set(o.id,{id:o.id,origin:url.origin,paths:[...o.paths]});
 }
 function principalFor(token){return authority.verify(token);}
 function scopeOf(p){return {actor:p.subject,tenant:p.tenant};}
 function capabilityFor(method){return method==='GET'?'connect.read':'connect.write';}
 // The path allowlist matches exactly, as the external action surface does.
 // A prefix match would let a declared `/api/values` reach
 // `/api/values/secret`, which is a path nobody reviewed.
 function pathAllowed(connector,path){
  return connector.paths.includes(path);
 }
 // The request identity is derived, not supplied. The same caller asking for
 // the same call gets the same key, so a retry cannot become a second write.
 function idempotencyKey(scope,connector,request){
  return digest({scope,connector:connector.id,method:request.method,path:request.path,bodyHash:request.bodyHash});
 }
 function prepare(input){
  const req=input===null||typeof input!=='object'?null:input;
  if(!exact(req,['token','connectorId','method','path','body']))deny('CONNECTOR_INVALID_REQUEST');
  const p=principalFor(req.token);
  const method=req.method;
  if(method!=='GET'&&method!=='POST')deny('CONNECTOR_METHOD_DENIED');
  const connector=connectors.get(req.connectorId);
  if(!connector)deny('CONNECTOR_UNAVAILABLE');
  if(!pathAllowed(connector,req.path))deny('CONNECTOR_PATH_DENIED');
  if(req.path.includes('..')||req.path.includes('\0')||/\s/.test(req.path))deny('CONNECTOR_PATH_DENIED');
  if(!p.capabilities.includes(capabilityFor(method)))deny('CAPABILITY_DENIED');
  let bodyHash=null,body;
  if(req.body!==undefined&&req.body!==null){
   if(method!=='POST')deny('CONNECTOR_METHOD_DENIED');
   const encoded=JSON.stringify(req.body);
   if(typeof encoded!=='string'||Buffer.byteLength(encoded)>MAX_BODY)deny('CONNECTOR_INPUT_LIMIT');
   body=encoded;bodyHash=digest(encoded);
  }
  const scope=scopeOf(p);
  const manifest={schema:'eternyx-connector-transport-v1',connectorId:connector.id,method,path:req.path,bodyHash,scope,principalId:p.tokenId,capability:capabilityFor(method),externalActions:method==='POST'};
  const reviewHash=digest(manifest);
  const key=idempotencyKey(scope,connector,{method,path:req.path,bodyHash});
  if(events.has(key)){
   const prior=runs.get(events.get(key));
   if(prior.reviewHash!==reviewHash)deny('CONNECTOR_EVENT_CONFLICT');
   return structuredClone(prior);
  }
  const t=now(),run={id:randomUUID(),manifest,reviewHash,idempotencyKey:key,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};
  runs.set(run.id,run);events.set(key,run.id);
  // The body is held apart from the manifest, so the manifest the reviewer
  // approves carries the hash of the body rather than the body, and the body
  // is the one thing that is actually sent.
  bodies.set(run.id,body);
  if(audit)audit.append(scope,'connector.requested',{connectorId:connector.id,method,path:req.path});
  return structuredClone(run);
 }
 async function execute(approval){
  if(!exact(approval,['token','id','reviewHash','confirmation']))deny('CONNECTOR_INVALID_APPROVAL');
  const p=principalFor(approval.token);
  const run=runs.get(approval.id);
  if(!run)deny('CONNECTOR_RUN_DENIED');
  if(!isDeepStrictEqual(scopeOf(p),run.manifest.scope))deny('CONNECTOR_SCOPE_DENIED');
  // A completed run replays its receipt instead of issuing the call again.
  if(run.state==='completed'&&run.result){return structuredClone(run);}
  if(run.state!=='awaiting_review')deny('CONNECTOR_RUN_INACTIVE');
  const t=now();
  if(t>=run.expiresAt){run.state='expired';deny('CONNECTOR_RUN_EXPIRED');}
  if(approval.reviewHash!==run.reviewHash||approval.confirmation!=='APPROVE '+run.reviewHash)deny('CONNECTOR_APPROVAL_REQUIRED');
  const connector=connectors.get(run.manifest.connectorId);
  if(!connector)deny('CONNECTOR_UNAVAILABLE');
  if(!p.capabilities.includes(run.manifest.capability))deny('CAPABILITY_DENIED');
  const prior=receipts.get(run.idempotencyKey);
  if(prior){
   run.state='completed';
   run.result=structuredClone(prior);
   return structuredClone(run);
  }
  run.state='running';
  const target=new URL(run.manifest.path,connector.origin);
  let response;
  try{
   response=await fetchImpl(new Request(target,{
    method:run.manifest.method,
    headers:{'accept':'application/json','content-type':'application/json'},
    body:run.manifest.bodyHash===null?undefined:(bodies.get(run.id)??undefined),
    redirect:'error',
    signal:AbortSignal.timeout(timeoutMs)
   }));
  }catch{run.state='failed';deny('CONNECTOR_TRANSPORT_FAILED');}
  if(!response||typeof response.status!=='number'||typeof response.text!=='function'){run.state='failed';deny('CONNECTOR_TRANSPORT_FAILED');}
  const declared=Number(response.headers?.get?.('content-length')??'0');
  if(Number.isFinite(declared)&&declared>maxBytes){run.state='failed';deny('CONNECTOR_RESPONSE_LIMIT');}
  let text;
  try{text=await response.text();}catch{run.state='failed';deny('CONNECTOR_TRANSPORT_FAILED');}
  if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>maxBytes){run.state='failed';deny('CONNECTOR_RESPONSE_LIMIT');}
  let payload=null;
  if(text.length>0){
   try{payload=JSON.parse(text);}catch{run.state='failed';deny('CONNECTOR_RESPONSE_INVALID');}
  }
  if(!response.ok){run.state='failed';deny('CONNECTOR_RESPONSE_STATUS');}
  const screened=context.screen({source:'connector',id:connector.id,content:text});
  const body={schema:'eternyx-connector-transport-receipt-v1',reviewHash:run.reviewHash,connectorId:connector.id,status:response.status,responseHash:digest(text),payload,modelContext:screened.shown?text:WITHHELD_MARKER,withheld:screened.shown?null:{reason:screened.reason,digest:screened.digest},externalActions:run.manifest.method==='POST'};
  const receipt={...body,resultHash:digest(body)};
  receipts.set(run.idempotencyKey,receipt);
  run.state='completed';run.result=receipt;
  bodies.delete(run.id);
  if(audit)audit.append(scopeOf(p),'connector.completed',{connectorId:connector.id,status:response.status});
  return structuredClone(run);
 }
 function cancel(token,id){
  const p=principalFor(token);
  const run=runs.get(id);
  if(!run)deny('CONNECTOR_RUN_DENIED');
  if(!isDeepStrictEqual(scopeOf(p),run.manifest.scope))deny('CONNECTOR_SCOPE_DENIED');
  if(run.state!=='awaiting_review')deny('CONNECTOR_RUN_INACTIVE');
  run.state='cancelled';
  return structuredClone(run);
 }
 function inspect(token,id){
  const p=principalFor(token);
  const run=runs.get(id);
  if(!run)deny('CONNECTOR_RUN_DENIED');
  if(!isDeepStrictEqual(scopeOf(p),run.manifest.scope))deny('CONNECTOR_SCOPE_DENIED');
  return structuredClone(run);
 }
 function catalog(){return [...connectors.values()].map(c=>({id:c.id,origin:c.origin,paths:[...c.paths]}));}
 return Object.freeze({catalog,prepare,execute,cancel,inspect});
}
export {digest as connectorDigest};
