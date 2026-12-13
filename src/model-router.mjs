const deny=code=>{throw Error(code);};

// This module is a transport, not a content boundary.
//
// It routes a request to a registered local adapter and bounds the calls.
// The content in a request was screened by the module that built it.
export const MODEL_BOUNDARY = Object.freeze({
  id: 'model-router.transport',
  kind: 'transport',
  screening: 'transport-policy',
  delegates: null,
  note: 'The router carries no content of its own; it applies transport policy.'
});

const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const bounded=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v,'utf8')<=max;
const purposes=Object.freeze({chat:'conversation',planning:'context',engineering:'projectContext',research:'researchContext'});
// Only trusted, explicitly registered local adapters. This cannot attest a
// supplied adapter's behavior or the egress policy of its model server.
// The router has two modes and only two.
//
// 'local-rehearsal' is the offline path: every provider is a loopback
// process and nothing leaves the machine.
//
// 'hosted-candidate' is the hosted path: every provider is a remote
// service reached over the network, and the router says so in its status.
//
// The mode is not a label that can be chosen freely. A remote provider
// registered under the local mode would make the status a lie, so it is
// refused; a local provider registered under the hosted mode would pretend
// that a request left the machine. Both are refused.
const MODES=Object.freeze(['local-rehearsal','hosted-candidate']);
export function createModelRouter({mode='locked',providers,routes,maxCalls=32,maxActive=2,maxInputBytes=262144,maxDurationMs=125000}={}){
 if(!MODES.includes(mode))deny('MODEL_ROUTER_LOCKED');
 if(!Array.isArray(providers)||providers.length<1||providers.length>4||!routes||Object.getPrototypeOf(routes)!==Object.prototype||Object.keys(routes).length<1||Object.keys(routes).length>4||!integer(maxCalls,1,256)||!integer(maxActive,1,4)||!integer(maxInputBytes,4096,2097152)||!integer(maxDurationMs,1,300000))deny('INVALID_ROUTER_CONFIG');
 const entries=new Map(),mapping=new Map();
  for(const p of providers){
   if(!exact(p,['id','adapter','maxActive'])||!label(p.id)||entries.has(p.id)||typeof p.adapter?.generate!=='function'||!integer(p.maxActive,1,4))deny('INVALID_ROUTER_PROVIDER');
   const locality=p.adapter.locality??'local';
   if(mode==='local-rehearsal'&&locality!=='local')deny('REMOTE_PROVIDER_IN_LOCAL_MODE');
   if(mode==='hosted-candidate'&&locality!=='remote')deny('LOCAL_PROVIDER_IN_HOSTED_MODE');
   entries.set(p.id,{generate:p.adapter.generate.bind(p.adapter),limit:p.maxActive,active:0,calls:0,failures:0,locality});
  }
 for(const [purpose,id] of Object.entries(routes)){
  if(!Object.hasOwn(purposes,purpose)||!entries.has(id))deny('INVALID_ROUTER_ROUTE');
  mapping.set(purpose,id);
 }
 let calls=0,active=0,inputBytes=0,timeouts=0,closed=false;
 function adapter(purpose){
  if(!mapping.has(purpose))deny('MODEL_PURPOSE_DISABLED');
  const provider=entries.get(mapping.get(purpose)),contextKey=purposes[purpose];
  return Object.freeze({async generate(request){
   if(closed)deny('MODEL_ROUTER_CLOSED');
   if(!exact(request,['system','objective'])&&!exact(request,['system','objective',contextKey]))deny('INVALID_ROUTED_REQUEST');
   if(!bounded(request.system,10000)||!bounded(request.objective,2000))deny('INVALID_ROUTED_REQUEST');
   if(Object.hasOwn(request,contextKey)){
    if(!bounded(request[contextKey],4096))deny('INVALID_ROUTED_REQUEST');
    try{JSON.parse(request[contextKey]);}catch{deny('INVALID_ROUTED_REQUEST');}
   }
   const input=structuredClone(request),size=Buffer.byteLength(JSON.stringify(input),'utf8');
   if(calls>=maxCalls||inputBytes+size>maxInputBytes)deny('MODEL_ROUTER_BUDGET');
   if(active>=maxActive||provider.active>=provider.limit)deny('MODEL_ROUTER_BUSY');
   // Charge before inference, including failures. No retry, fallback, provider
   // changes, external dispatch or implicit context sharing.
   calls++;inputBytes+=size;active++;provider.calls++;provider.active++;
   // A deadline bounds the caller's wait, not the adapter's actual work.
   // Hold both concurrency slots until the adapter settles, even after timeout.
   // Never retry, switch providers or report a late reply as successful.
   const timeout=Symbol('router deadline');
   let timer;
   // Preserve immediate provider dispatch: existing cancellation callers
   // may signal an already-running adapter as soon as generate returns.
   let work;
   try{work=Promise.resolve(provider.generate(input));}
   catch(error){work=Promise.reject(error);}
   const pending=work.finally(()=>{active--;provider.active--;});
   const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(timeout),maxDurationMs);});
   try{
    const result=await Promise.race([pending,deadline]);
    if(!bounded(result,262144))deny('INVALID_ROUTED_RESPONSE');
    if(closed)deny('MODEL_ROUTER_CLOSED');
    return result;
   }catch(error){
    provider.failures++;
    if(error===timeout){timeouts++;deny('ROUTED_MODEL_TIMEOUT');}
    deny('ROUTED_MODEL_FAILED');
   }finally{clearTimeout(timer);}
  }});
 }
  function status(){return {mode,closed,calls,active,inputBytes,maxCalls,maxActive,maxInputBytes,maxDurationMs,timeouts,routes:Object.fromEntries(mapping),providers:[...entries].map(([id,p])=>({id,locality:p.locality,active:p.active,calls:p.calls,failures:p.failures,maxActive:p.limit}))};}
 function close(){closed=true;}
 return Object.freeze({adapter,status,close});
}
