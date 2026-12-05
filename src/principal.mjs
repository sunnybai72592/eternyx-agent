import {createHmac,timingSafeEqual,randomUUID} from 'node:crypto';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const base64url=v=>Buffer.from(v).toString('base64url');
const decode=v=>Buffer.from(v,'base64url');
const skew=()=>30000;

// Capability sets are granted by role and never by model output. A principal
// can only exercise capabilities its role carries, regardless of autonomy level.
const ROLE_CAPABILITIES=Object.freeze({
 observer:Object.freeze(['mission.read','audit.read']),
 assistant:Object.freeze(['mission.read','audit.read','memory.read','tool.deterministic']),
 operator:Object.freeze(['mission.read','audit.read','memory.read','tool.deterministic','mission.submit','tool.filesystem','connect.read']),
 specialist:Object.freeze(['mission.read','audit.read','memory.read','tool.deterministic','mission.submit','tool.filesystem','connect.read','mission.execute','tool.network','connect.write']),
 manager:Object.freeze(['mission.read','audit.read','memory.read','tool.deterministic','mission.submit','tool.filesystem','connect.read','mission.execute','tool.network','connect.write','mission.approve','workforce.spawn','tool.shell']),
 executive:Object.freeze(['mission.read','audit.read','memory.read','tool.deterministic','mission.submit','tool.filesystem','connect.read','mission.execute','tool.network','connect.write','mission.approve','workforce.spawn','tool.shell','tool.financial','tool.cyber'])
});
const ROLE_LEVEL=Object.freeze({observer:0,assistant:1,operator:2,specialist:3,manager:4,executive:5});

// Autonomy level bounds what may be delegated. It never widens the capability
// set, which stays bound to the role. Higher autonomy is not higher privilege:
// every action still executes inside its independently authorized scope.
//
// L0 observer, L1 assistant, L2 operator (individual approval per action),
// L3 specialist (preauthorized routine operations), L4 manager (coordinated
// operations inside delegated limits), L5 executive (continuous management
// under an approved mandate).
const LEVEL_LIMITS=Object.freeze({
 0:Object.freeze({approvalFloor:true,maxParallelWorkers:1,productionAccess:false,externalTransactions:false,preauthorized:false}),
 1:Object.freeze({approvalFloor:true,maxParallelWorkers:1,productionAccess:false,externalTransactions:false,preauthorized:false}),
 2:Object.freeze({approvalFloor:true,maxParallelWorkers:2,productionAccess:false,externalTransactions:false,preauthorized:false}),
 3:Object.freeze({approvalFloor:false,maxParallelWorkers:4,productionAccess:false,externalTransactions:false,preauthorized:true}),
 4:Object.freeze({approvalFloor:false,maxParallelWorkers:8,productionAccess:true,externalTransactions:false,preauthorized:true}),
 5:Object.freeze({approvalFloor:false,maxParallelWorkers:16,productionAccess:true,externalTransactions:true,preauthorized:true})
});
// Capabilities that change state outside the agent and therefore always
// require an explicit approval until the level permits preauthorization.
const SIDE_EFFECTING=Object.freeze(['mission.execute','tool.network','tool.shell','tool.financial','tool.cyber','connect.write','workforce.spawn']);
const PREAUTHORIZABLE=Object.freeze(['mission.execute','tool.network','connect.write','workforce.spawn']);
const KEY_MIN=32;

function checkKey(key){
 if(!Buffer.isBuffer(key)||key.length<KEY_MIN)deny('INVALID_PRINCIPAL_KEY');
 return key;
}
function checkClaims(v){
 if(!exact(v,['v','sub','tenant','role','iat','exp','jti']))deny('INVALID_PRINCIPAL_CLAIMS');
 if(v.v!==1||!label(v.sub)||!label(v.tenant)||!Object.hasOwn(ROLE_CAPABILITIES,v.role))deny('INVALID_PRINCIPAL_CLAIMS');
 if(!integer(v.iat,0,Number.MAX_SAFE_INTEGER)||!integer(v.exp,0,Number.MAX_SAFE_INTEGER)||v.exp<=v.iat)deny('INVALID_PRINCIPAL_CLAIMS');
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.jti))deny('INVALID_PRINCIPAL_CLAIMS');
 return v;
}
// Deterministic serialization so a verifier never depends on key ordering.
function canonical(v){
 const keys=Object.keys(v).sort();
 return keys.map(k=>JSON.stringify(k)+':'+JSON.stringify(v[k]===undefined?null:v[k])).join('|');
}
function sign(key,payload){
 return createHmac('sha256',key).update(payload).digest();
}
function equal(a,b){
 if(a.length!==b.length)return false;
 return timingSafeEqual(a,b);
}

// Authenticated principal authority. The signing key is supplied by a trusted
// operator and is never persisted, exported or derivable from a token. Every
// downstream scope check resolves from a verified principal, never from a
// caller-supplied actor or tenant label.
export function createPrincipalAuthority({key,clock=Date.now}={}){
 const secret=checkKey(key);
 if(typeof clock!=='function')deny('INVALID_PRINCIPAL_CONFIG');
 let closed=false;
 const now=()=>{const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER))deny('INVALID_CLOCK');return t;};
 function issue(claims){
  if(closed)deny('PRINCIPAL_AUTHORITY_CLOSED');
  if(!exact(claims,['sub','tenant','role','ttlMs']))deny('INVALID_PRINCIPAL_REQUEST');
  if(!label(claims.sub)||!label(claims.tenant)||!Object.hasOwn(ROLE_CAPABILITIES,claims.role))deny('INVALID_PRINCIPAL_REQUEST');
  if(!integer(claims.ttlMs,60000,86400000))deny('INVALID_PRINCIPAL_REQUEST');
  const issued=now();
  const payload={v:1,sub:claims.sub,tenant:claims.tenant,role:claims.role,iat:issued,exp:issued+claims.ttlMs,jti:randomUUID()};
  const body=base64url(JSON.stringify(payload));
  const signature=base64url(sign(secret,body));
  return Object.freeze({token:'v1.'+body+'.'+signature,expiresAt:payload.exp,subject:payload.sub,tenant:payload.tenant,role:payload.role});
 }
 function verify(token){
  if(closed)deny('PRINCIPAL_AUTHORITY_CLOSED');
  if(typeof token!=='string'||token.length>4096)deny('INVALID_PRINCIPAL_TOKEN');
  const parts=token.split('.');
  if(parts.length!==3||parts[0]!=='v1')deny('INVALID_PRINCIPAL_TOKEN');
  let payload;
  try{payload=JSON.parse(decode(parts[1]).toString('utf8'));}catch{deny('INVALID_PRINCIPAL_TOKEN');}
  checkClaims(payload);
  const expected=sign(secret,parts[1]);
  let provided;
  try{provided=decode(parts[2]);}catch{deny('INVALID_PRINCIPAL_TOKEN');}
  if(!equal(expected,provided))deny('PRINCIPAL_SIGNATURE_INVALID');
  const t=now();
  if(t>=payload.exp)deny('PRINCIPAL_EXPIRED');
  if(t<payload.iat-skew())deny('PRINCIPAL_NOT_YET_VALID');
  return Object.freeze({subject:payload.sub,tenant:payload.tenant,role:payload.role,level:ROLE_LEVEL[payload.role],capabilities:ROLE_CAPABILITIES[payload.role],limits:LEVEL_LIMITS[ROLE_LEVEL[payload.role]],issuedAt:payload.iat,expiresAt:payload.exp,tokenId:payload.jti});
 }
 // Capability and limit checks used by every scoped subsystem.
 function requireCapability(principal,capability){
  if(!principal||!Array.isArray(principal.capabilities))deny('INVALID_PRINCIPAL');
  if(!principal.capabilities.includes(capability))deny('CAPABILITY_DENIED');
  return true;
 }
  // Approval and capability are independent gates: approval never grants a
  // capability the role lacks. A missing capability therefore always counts as
  // approval-required, because no approval can substitute for it.
  function requiresApproval(principal,capability){
   if(!principal||!Array.isArray(principal.capabilities))deny('INVALID_PRINCIPAL');
   if(!SIDE_EFFECTING.includes(capability))return false;
   if(!principal.capabilities.includes(capability))return true;
   if(!principal.limits.preauthorized)return true;
   return !PREAUTHORIZABLE.includes(capability);
  }
 function limitsFor(principal){
  if(!principal||!principal.limits)deny('INVALID_PRINCIPAL');
  return principal.limits;
 }
 function close(){closed=true;}
 return Object.freeze({issue,verify,requireCapability,requiresApproval,limitsFor,close});
}
export const PRINCIPAL_ROLES=Object.freeze(Object.keys(ROLE_CAPABILITIES));
export const PRINCIPAL_LEVELS=Object.freeze(Object.keys(LEVEL_LIMITS).map(Number));
export const PRINCIPAL_CAPABILITIES=Object.freeze([...new Set(Object.values(ROLE_CAPABILITIES).flat())]);
export {canonical as canonicalPrincipalClaims,ROLE_CAPABILITIES,LEVEL_LIMITS};
