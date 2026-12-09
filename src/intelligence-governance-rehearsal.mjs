// Offline composition only: trusted local identity -> durable synthetic quota
// reservation -> fixed mock response -> settlement. No real inference.
import {createOfflineQuotaIdentity} from './quota-identity-rehearsal.mjs';
import {openQuotaRehearsal} from './quota-rehearsal.mjs';
import {buildMockRequest,parseMockResponse,PROFILE} from './openrouter-mock-transport.mjs';

const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=()=>{throw Error('INTELLIGENCE_REHEARSAL_CONFIG_DENIED')};

function fixedEnvelope(scenario){
 return {
  kind:'response',elapsedMs:100,status:scenario==='rate-limit'?429:200,contentType:'application/json',
  body:JSON.stringify({id:'gen-fixture-governance-v1',model:PROFILE.model,provider:PROFILE.providerLabel,
   choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'Hello fixture'}}],
   usage:{prompt_tokens:16,completion_tokens:3,total_tokens:19,cost:0,is_byok:false}})
 };
}

// All configuration, including path, key, clock, registry and scenario, is
// trusted operator configuration. Never construct this from a client request.
export function openIntelligenceGovernanceRehearsal(config){
 if(!exact(config,['mode','path','product','key','clock','bindings','scenario'])||
    config.mode!=='offline-rehearsal'||!['success','rate-limit'].includes(config.scenario))deny();
 const {path,product,key,clock,bindings,scenario}=config;
 const identity=createOfflineQuotaIdentity({mode:'offline-rehearsal',product,key,clock,bindings});
 let quota;
 try{quota=openQuotaRehearsal(path,{mode:'offline-rehearsal',clock})}catch(e){identity.close();throw e}
 let closed=false;
 function scoped(token,input){
  if(closed)throw Error('INTELLIGENCE_REHEARSAL_CLOSED');
  // Authenticate again for each operation. The public operation accepts a
  // token and exact request only, never a serialized identity projection.
  const p=identity.project(token,input);
  return {scope:{product:p.product,tenant:p.tenantId,actor:p.actorId},id:p.assessmentArgs.p_key};
 }
 function run(token,input){
  const {scope,id}=scoped(token,input);
  const mock={mode:'mock-only',requestId:id,modelAlias:PROFILE.alias,fixtureId:'synthetic-greeting-v1'};
  buildMockRequest(mock); // Validate fixed descriptor; never dispatch it.
  const reservation=quota.reserve(scope,{requestId:id,maxCostMicroUsd:0});
  // There is deliberately no external callback or client envelope. If a
  // failure interrupts this sequence, the existing ledger holds the slot.
  const envelope=fixedEnvelope(scenario),parsed=parseMockResponse(mock,envelope);
  const receipt=quota.finish(scope,id,envelope);
  const complete=receipt.state==='settled'&&parsed.status==='complete';
  return Object.freeze({
   schema:'eternyx-governance-rehearsal-v1',mode:'offline-rehearsal',requestKey:id,
   status:complete?'synthetic-complete':'uncertain',text:complete?parsed.text:null,
   reservation:Object.freeze(reservation),receipt:Object.freeze(receipt),
   usage:Object.freeze({...parsed.usage}),externalDispatch:false,
   retryAllowed:false,objectiveVerified:false
  });
 }
 function inspect(token,input){
  const {scope,id}=scoped(token,input);
  const receipt=quota.inspect(scope,id);
  return receipt?Object.freeze(receipt):null;
 }
 function close(){if(!closed){closed=true;try{quota.close()}finally{identity.close()}}}
 return Object.freeze({run,inspect,close});
}
