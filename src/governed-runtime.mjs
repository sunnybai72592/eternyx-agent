import {createPrincipalAuthority} from './principal.mjs';
import {createMissionGovernor,validateMissionContract} from './mission-protocol.mjs';
import {openCostLedger,MICRO} from './cost-ledger.mjs';
import {openAuditChain} from './audit-chain.mjs';
import {createMissionRuntime,validateMission,estimateMissionCost} from './core.mjs';
import {createConnectorTransport} from './connector-transport.mjs';
import {createAutonomyRuntime} from './autonomy-runtime.mjs';
import {createExecutionRuntime} from './execution-runtime.mjs';

const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;

// Governed runtime. The actor and tenant of every action come from a verified
// principal, never from a caller-supplied label. The mission contract states
// the limits, the ledger enforces the money and the audit chain records what
// happened. A model, manifest or prompt cannot widen any of them.
//
// Nothing here grants authority: the principal only carries what an operator
// signed into it, and the contract can never exceed the principal's limits.
export function createGovernedRuntime({key,clock=Date.now,ledgerPath,auditPath,estimator,origins,fetchImpl,commands,root,binDirs,executionTimeoutMs,executionMaxBytes}={}){
 if(!Buffer.isBuffer(key)||key.length<32)deny('INVALID_PRINCIPAL_KEY');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 if(ledgerPath!==undefined&&typeof ledgerPath!=='string')deny('INVALID_LEDGER_CONFIG');
 if(auditPath!==undefined&&typeof auditPath!=='string')deny('INVALID_AUDIT_CONFIG');
 if(estimator!==undefined&&typeof estimator!=='function')deny('INVALID_COST_ESTIMATOR');
 const authority=createPrincipalAuthority({key,clock});
 const governor=createMissionGovernor({key,clock});
 const missions=createMissionRuntime({clock});
 const ledger=ledgerPath!==undefined?openCostLedger(ledgerPath,{clock}):null;
 const audit=auditPath!==undefined?openAuditChain(auditPath,{key,clock}):null;
 // The connector transport shares this runtime's authority and audit chain, so
 // an outbound call is scoped and recorded exactly like a local execution.
 const connectors=origins!==undefined?createConnectorTransport({mode:'loopback-rehearsal',origins,clock,authority,audit,fetchImpl}):null;
 // Delegation shares this runtime's identity plane and audit chain, so a
 // delegated worker is scoped and recorded like any other execution.
 const autonomy=createAutonomyRuntime({key,authority,clock,audit,ledger});
 // The local execution runtime shares the identity plane, the ledger and the
 // audit chain. A command therefore runs with the same authority, the same
 // money and the same trail as any other governed action.
 const execution=commands!==undefined?createExecutionRuntime({mode:'local-rehearsal',authority,clock,audit,ledger,commands,root,binDirs,timeoutMs:executionTimeoutMs,maxBytes:executionMaxBytes}):null;
 const scopeOf=principal=>Object.freeze({actor:principal.subject,tenant:principal.tenant,resource:'local-compute'});
 // The ledger and the audit chain are keyed by tenant and actor only. The
 // execution resource is a local constant, not an authority dimension.
 const subjectOf=principal=>Object.freeze({actor:principal.subject,tenant:principal.tenant});
 function issue(request){return authority.issue(request);}
 function principal(token){return authority.verify(token);}
 // Authorize a mission contract for a verified principal and open its budget.
 // The ledger ceiling comes from the contract and can never be raised later.
 function authorize(token,contract){
  const p=authority.verify(token);
  validateMissionContract(contract);
  const authorization=governor.authorize(p,contract);
  if(ledger){
   try{ledger.openMission(subjectOf(p),contract.mission_id,Math.round(contract.constraints.maximum_cost_usd*MICRO));}
   catch(e){deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':'LEDGER_DENIED');}
  }
  if(audit)audit.append(subjectOf(p),'mission.authorized',{missionId:contract.mission_id,level:contract.autonomy_level,mode:contract.execution_mode});
  return Object.freeze({...authorization,principal:p});
 }
 // Reserve funds before any billable work happens.
 function reserve(token,contract,amountUsd){
  const p=authority.verify(token);
  validateMissionContract(contract);
  return governor.reserve(p,contract,amountUsd);
 }
 // Settle the actual cost and release the unused part of the reservation.
 function settle(token,contract,amountUsd){
  const p=authority.verify(token);
  validateMissionContract(contract);
  const r=governor.settle(p,contract,amountUsd);
  if(audit)audit.append(subjectOf(p),'mission.settled',{missionId:contract.mission_id,amountUsd});
  return r;
 }
 // Execute a mission under the governance plane. The contract must cover
 // every tool the mission uses, the cost is reserved before execution and the
 // audit chain records the outcome.
 function execute(token,contract,mission,{ttlMs=60000}={}){
  const p=authority.verify(token);
  validateMissionContract(contract);
  if(contract.owner_id!==p.subject)deny('OWNER_MISMATCH');
  if(!integer(ttlMs,1,300000))deny('INVALID_TTL');
  const scope=scopeOf(p);
  const plan=structuredClone(mission);
  validateMission(plan);
  // Every tool the mission actually uses must be inside the contract.
  for(const task of plan.tasks){
   if(!contract.authorized_tools.includes(task.tool))deny('TOOL_NOT_AUTHORIZED');
  }
  const authorization=governor.authorize(p,contract);
  const cost=estimateMissionCost(plan,estimator);
  if(cost.micro>Math.round(contract.constraints.maximum_cost_usd*MICRO))deny('COST_LIMIT_EXCEEDED');
  if(ledger){
   // Opening is idempotent and a ceiling can never be raised, so a mission
   // budget stays exactly at the level the contract declared.
   try{ledger.openMission(subjectOf(p),contract.mission_id,Math.round(contract.constraints.maximum_cost_usd*MICRO));}
   catch(e){deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':'LEDGER_DENIED');}
   if(cost.micro>0){
    try{ledger.reserve(subjectOf(p),contract.mission_id,cost.micro);}catch(e){deny(e.message==='COST_LIMIT_EXCEEDED'?'COST_LIMIT_EXCEEDED':'LEDGER_DENIED');}
   }
  }
  const grant=missions.approve(scope,plan,ttlMs);
  let result;
  try{
   result=missions.execute(scope,grant.grantId,plan);
  }catch(e){
   if(ledger)try{ledger.release(subjectOf(p),contract.mission_id);}catch{}
   if(audit)audit.append(subjectOf(p),'mission.failed',{missionId:contract.mission_id,code:e.message});
   throw e;
  }
  if(ledger&&cost.micro>0)try{ledger.settle(subjectOf(p),contract.mission_id,cost.micro);}catch{}
  if(audit)audit.append(subjectOf(p),'mission.completed',{missionId:contract.mission_id,costUsd:cost.usd,receipts:result.receipts.length});
  return Object.freeze({...result,authorization:{...authorization,scope},costUsd:cost.usd});
 }
 function auditState(){return audit?audit.verify():null;}
 function auditEntries(scope,limit){return audit?audit.entries(scope,limit):[];}
  function close(){
   execution?.close();
   autonomy.close();
   authority.close();governor.close();
   if(ledger)ledger.close();
   if(audit)audit.close();
  }
  return Object.freeze({issue,principal,authorize,reserve,settle,execute,auditState,auditEntries,scopeOf,connectors,autonomy,execution,close});
}
