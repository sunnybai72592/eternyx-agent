// Offline local-principal rehearsal only. No Supabase bearer authentication,
// database calls, provider dispatch, credential issuance or execution grants.
// Trusted server configuration, never browser input, constructs this adapter.
import {createPrincipalAuthority} from './principal.mjs';

const deny=()=>{throw Error('QUOTA_IDENTITY_DENIED')};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)&&v!=='00000000-0000-0000-0000-000000000000';
const products=['agent','universe'];
const MAX_TTL=300000;
const keyFor=(tenant,actor)=>tenant+':'+actor;
const canonicalToken=v=>typeof v==='string'&&v.length<=4096&&/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v)&&v.split('.').slice(1).every(s=>Buffer.from(s,'base64url').toString('base64url')===s);

export function createOfflineQuotaIdentity(config){
 if(!exact(config,['mode','product','key','clock','bindings'])||config.mode!=='offline-rehearsal'||!products.includes(config.product)||!Buffer.isBuffer(config.key)||config.key.length!==32||typeof config.clock!=='function'||!Array.isArray(config.bindings)||config.bindings.length>256)deny();
 const {product,clock}=config;
 // Defensive copies: external mutation of the supplied key or bindings cannot
 // alter the authority's configured identity mapping.
 const key=Buffer.from(config.key);
 const entries=new Map(),ids=new Set();
 for(const b of config.bindings){
  if(!exact(b,['principalId','tenantId','actorId','enabled'])||![b.principalId,b.tenantId,b.actorId].every(uuid)||typeof b.enabled!=='boolean')deny();
  const lookup=keyFor(b.tenantId,b.actorId);
  if(entries.has(lookup)||ids.has(b.principalId))deny();
  ids.add(b.principalId);entries.set(lookup,Object.freeze({...b}));
 }
 const authority=createPrincipalAuthority({key,clock});
 let closed=false;
 function project(token,input){
  if(closed||!canonicalToken(token)||!exact(input,['requestKey','maxCostMicroUsd'])||!uuid(input.requestKey)||input.maxCostMicroUsd!==0)deny();
  try{
   const p=authority.verify(token),now=clock();
   if(!Number.isSafeInteger(now)||now<0||!uuid(p.subject)||!uuid(p.tenant)||p.issuedAt>now||p.expiresAt<=now||p.expiresAt-p.issuedAt>MAX_TTL||!p.capabilities.includes('mission.submit'))deny();
   const b=entries.get(keyFor(p.tenant,p.subject));
   if(!b||!b.enabled)deny();
   // This is a proposal to the private, deny-only assessment routine, not a
   // reservation, authorization, attestation or transferable credential.
   return Object.freeze({
    schema:'eternyx-quota-identity-rehearsal-v1',
    mode:'offline-rehearsal',
    product,
    tenantId:b.tenantId,
    actorId:b.actorId,
    assessmentArgs:Object.freeze({p_principal:b.principalId,p_key:input.requestKey,p_budget:0}),
    allowed:false,externalDispatch:false,automaticFallback:false,costMicroUsd:null
   });
  }catch{deny();}
 }
 function close(){if(!closed){closed=true;authority.close();key.fill(0);entries.clear();}}
 return Object.freeze({project,close});
}
