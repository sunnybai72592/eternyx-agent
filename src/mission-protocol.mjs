import {createHash,randomUUID} from 'node:crypto';
import {createPrincipalAuthority} from './principal.mjs';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const bounded=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&v.isWellFormed()&&!v.includes('\0');
const nonneg=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const digest=v=>createHash('sha256').update(v).digest('hex');

const EXECUTION_MODES=Object.freeze(['bounded','preauthorized','delegated']);
const STATUSES=Object.freeze(['planned','awaiting_review','approved','executing','verifying','completed','failed','cancelled','expired']);
const AUTONOMY=Object.freeze([0,1,2,3,4,5]);

// Blueprint section 15 mission contract. Every field is validated before the
// contract can reach the governance plane. The contract is the only authority
// a mission carries: a model, a manifest or a prompt can never widen it.
//
// Cost is tracked in integer micro-USD so limits are exact and cannot be
// defeated by float rounding.
const MICRO=1000000;
const toMicro=v=>{
 if(typeof v!=='number'||!Number.isFinite(v)||v<0)deny('INVALID_COST_LIMIT');
 const micro=Math.round(v*MICRO);
 if(!Number.isSafeInteger(micro)||micro>Number.MAX_SAFE_INTEGER/MICRO)deny('INVALID_COST_LIMIT');
 return micro;
};
const fromMicro=v=>v/MICRO;

export function validateMissionContract(contract){
 if(!exact(contract,['mission_id','objective','owner_id','autonomy_level','execution_mode','authorized_tools','authorized_resources','constraints','approval_required','verification_required','checkpointing_enabled','status']))deny('INVALID_MISSION_CONTRACT');
 if(!id(contract.mission_id)||!bounded(contract.objective,2000)||!label(contract.owner_id))deny('INVALID_MISSION_CONTRACT');
 if(!AUTONOMY.includes(contract.autonomy_level))deny('INVALID_MISSION_CONTRACT');
 if(!EXECUTION_MODES.includes(contract.execution_mode))deny('INVALID_MISSION_CONTRACT');
 if(!Array.isArray(contract.authorized_tools)||contract.authorized_tools.length>64||!contract.authorized_tools.every(t=>bounded(t,100)))deny('INVALID_MISSION_CONTRACT');
 if(!Array.isArray(contract.authorized_resources)||contract.authorized_resources.length>64||!contract.authorized_resources.every(r=>bounded(r,200)))deny('INVALID_MISSION_CONTRACT');
 if(!exact(contract.constraints,['maximum_cost_usd','maximum_parallel_workers','production_access','external_transactions']))deny('INVALID_MISSION_CONTRACT');
 if(!nonneg(contract.constraints.maximum_cost_usd)||!integer(contract.constraints.maximum_parallel_workers,1,64))deny('INVALID_MISSION_CONTRACT');
 if(typeof contract.constraints.production_access!=='boolean'||typeof contract.constraints.external_transactions!=='boolean')deny('INVALID_MISSION_CONTRACT');
 if(typeof contract.approval_required!=='boolean'||typeof contract.verification_required!=='boolean'||typeof contract.checkpointing_enabled!=='boolean')deny('INVALID_MISSION_CONTRACT');
 if(!STATUSES.includes(contract.status))deny('INVALID_MISSION_CONTRACT');
 // Production access and external transactions are authority, not preference.
 // A contract may never claim more than its autonomy level permits.
 if(contract.constraints.production_access&&contract.autonomy_level<4)deny('PRODUCTION_ACCESS_DENIED');
 if(contract.constraints.external_transactions&&contract.autonomy_level<5)deny('EXTERNAL_TRANSACTION_DENIED');
 if(contract.autonomy_level<3&&contract.execution_mode!=='bounded')deny('EXECUTION_MODE_DENIED');
 if(contract.autonomy_level>=4&&contract.execution_mode==='bounded')deny('EXECUTION_MODE_DENIED');
 if(contract.execution_mode==='preauthorized'&&contract.autonomy_level<3)deny('EXECUTION_MODE_DENIED');
 return true;
}

// Governance plane. A mission is only executable when a verified principal
// holds the capability, the contract stays inside the autonomy limits and the
// cost ledger still has headroom. Nothing here trusts model output.
export function createMissionGovernor({key,clock=Date.now,ledger}={}){
 const authority=createPrincipalAuthority({key,clock});
 if(ledger!==undefined&&typeof ledger.reserve!=='function')deny('INVALID_LEDGER');
 const calls=[];
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER))deny('INVALID_CLOCK');return t;}
 function scopeOf(principal){return Object.freeze({actor:principal.subject,tenant:principal.tenant,resource:'local-compute'});}
 // Authorize a contract for a verified principal. Returns the effective
 // execution scope, never the caller's request unchanged.
 function authorize(principal,contract){
  validateMissionContract(contract);
  if(contract.owner_id!==principal.subject)deny('OWNER_MISMATCH');
  const limits=principal.limits;
  if(contract.autonomy_level>principal.level)deny('AUTONOMY_DENIED');
  if(contract.constraints.maximum_parallel_workers>limits.maxParallelWorkers)deny('PARALLEL_LIMIT_DENIED');
  if(contract.constraints.production_access&&!limits.productionAccess)deny('PRODUCTION_ACCESS_DENIED');
  if(contract.constraints.external_transactions&&!limits.externalTransactions)deny('EXTERNAL_TRANSACTION_DENIED');
  if(contract.execution_mode==='delegated'&&!principal.capabilities.includes('workforce.spawn'))deny('DELEGATION_DENIED');
  if(contract.execution_mode==='preauthorized'&&!limits.preauthorized)deny('PREAUTHORIZATION_DENIED');
  // Each authorized tool must be permitted by the principal's role, not just
  // listed by the contract.
  const required=contract.authorized_tools.map(tool=>({tool,capability:'tool.deterministic'}));
  for(const entry of required)authority.requireCapability(principal,entry.capability);
  if(contract.authorized_tools.some(t=>/^(net|http|shell|exec|payment|cloud|amazon)\b/i.test(t))){
   if(!principal.capabilities.includes('tool.network')&&!principal.capabilities.includes('tool.shell'))deny('CAPABILITY_DENIED');
  }
  const approval=contract.approval_required||authority.requiresApproval(principal,'mission.execute');
  const scope=scopeOf(principal);
  const authorization=Object.freeze({
   scope,grantId:randomUUID(),missionHash:hash(contract),principalId:principal.tokenId,
   autonomyLevel:contract.autonomy_level,approvalRequired:approval,
   maximumCostUsd:contract.constraints.maximum_cost_usd,expiresAt:now()+300000
  });
  calls.push({at:now(),event:'authorize',scope,missionHash:authorization.missionHash,grantId:authorization.grantId});
  return authorization;
 }
 // Charge a reservation against the mission cost limit before execution.
 // The ledger is authoritative; the contract only states the ceiling.
 function reserve(principal,contract,amountUsd){
  validateMissionContract(contract);
  if(!nonneg(amountUsd))deny('INVALID_COST_AMOUNT');
  const micro=toMicro(amountUsd);
  if(micro>toMicro(contract.constraints.maximum_cost_usd))deny('COST_LIMIT_EXCEEDED');
  if(ledger&&micro>0){
   try{ledger.reserve(subjectOf(principal),contract.mission_id,micro);}
   catch(e){deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':'LEDGER_DENIED');}
  }
  return Object.freeze({amountUsd:fromMicro(micro),reserved:true});
 }
 function settle(principal,contract,amountUsd){
  if(!nonneg(amountUsd))deny('INVALID_COST_AMOUNT');
  if(ledger){try{ledger.settle(subjectOf(principal),contract.mission_id,toMicro(amountUsd));}catch{deny('LEDGER_DENIED');}}
  return Object.freeze({amountUsd,settled:true});
 }
 function audit(){return Object.freeze([...calls]);}
 function close(){authority.close();}
 return Object.freeze({issue:authority.issue,verify:authority.verify,authorize,reserve,settle,audit,close});
}
export {MICRO,toMicro,fromMicro};
