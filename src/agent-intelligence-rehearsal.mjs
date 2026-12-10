// Fixed synthetic multi-turn mission, never a general inference transport.
// Each turn accounts for a distinct mock quota attempt before returning the
// scripted response to the existing governed agent loop.
import {createHash} from 'node:crypto';
import {createAgentLoop,runDigest} from './agent-loop.mjs';
import {createAgentAuthorizer} from './agent-authorization.mjs';
import {openIntelligenceGovernanceRehearsal} from './intelligence-governance-rehearsal.mjs';
import {createObjectiveVerifier,createToolEvidenceAdjudicator} from './objective-verifier.mjs';

const OBJECTIVE='Synthetic fixture: add 2, 3 and 5; then add 4 to the verified sum.';
// The reviewed acceptance criteria for the fixture. They are declared here,
// outside the model's reach, and they name the receipt output that satisfies
// the objective. The second step depends on the first, so the criterion is
// the final verified sum.
const CRITERIA=Object.freeze([Object.freeze({id:'fixture-final-sum',statement:'tool:math.sum.sum == 14'})]);
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)&&v!=='00000000-0000-0000-0000-000000000000';
const deny=code=>{throw Error(code)};
function turnKey(runKey,step){
 const h=createHash('sha256').update('eternyx-agent-fixture-v2:'+runKey+':'+step).digest('hex');
 return h.slice(0,8)+'-'+h.slice(8,12)+'-8'+h.slice(13,16)+'-a'+h.slice(17,20)+'-'+h.slice(20,32);
}
function observation(request,id,expected){
 const m=request.messages.at(-1);
 if(m?.role!=='tool'||m.toolCallId!==id||m.name!=='math.sum')deny('FIXTURE_OBSERVATION_DENIED');
 const out=JSON.parse(m.content);
 if(out?.sum!==expected)deny('FIXTURE_OBSERVATION_DENIED');
 return out.sum;
}
function scriptedTurn(step,request){
 if(step===1)return {text:null,toolCalls:[{id:'fixture-sum-1',name:'math.sum',arguments:{values:[2,3,5]}}]};
 if(step===2)return {text:null,toolCalls:[{id:'fixture-sum-2',name:'math.sum',arguments:{values:[observation(request,'fixture-sum-1',10),4]}}]};
 if(step===3)return {text:'Synthetic verified tool result: '+observation(request,'fixture-sum-2',14),toolCalls:[]};
 deny('FIXTURE_STEP_DENIED');
}
function checkInput(input){
 if(!exact(input,['runKey','maxCostMicroUsd'])||!uuid(input.runKey)||input.maxCostMicroUsd!==0)deny('AGENT_INTELLIGENCE_INPUT_DENIED');
}

// Configuration is trusted local operator input. No browser routes, arbitrary
// transport, model, objective, fixture response, callback or live mode.
export function openAgentIntelligenceRehearsal(config){
 if(!exact(config,['mode','path','product','key','clock','bindings','scenario'])||config.mode!=='offline-rehearsal')deny('AGENT_INTELLIGENCE_CONFIG_DENIED');
 const governance=openIntelligenceGovernanceRehearsal(config);
 let closed=false,busy=false;
 function checkOpen(){if(closed)deny('AGENT_INTELLIGENCE_CLOSED')}
 async function run(token,input){
  checkOpen();checkInput(input);
  if(busy)deny('AGENT_INTELLIGENCE_BUSY');
  busy=true;
  const runKey=input.runKey,accounting=[];
  try{
   let step=0;
   const transport=Object.freeze({async complete(request){
    step++;
    if(step>3)deny('FIXTURE_STEP_DENIED');
    const key=turnKey(runKey,step);
    // Reauthenticate and consume quota even for the final model answer.
    // The old greeting envelope is a simulated accounting fixture, NOT
    // the actual tool-calling response or measured model token usage.
    const receipt=governance.run(token,{requestKey:key,maxCostMicroUsd:0});
    accounting.push(Object.freeze({step,requestKey:key,reservation:receipt.reservation,receipt:receipt.receipt,usage:receipt.usage}));
    if(receipt.status!=='synthetic-complete')deny('AGENT_INTELLIGENCE_UNCERTAIN');
    return scriptedTurn(step,request);
   }});
    const verifier=createObjectiveVerifier({mode:'offline-rehearsal',scope:{actor:'local-operator',tenant:'local'},clock:config.clock,adjudicator:createToolEvidenceAdjudicator()});
    const loop=createAgentLoop({transport,authorizer:createAgentAuthorizer({clock:config.clock}),maxSteps:3,maxCalls:2,maxTokens:128,allowedTools:['math.sum'],verifier,criteria:CRITERIA});
    const result=await loop.run(OBJECTIVE);
    const unknown=accounting.some(a=>a.receipt.costMicroUsd===null);
    return Object.freeze({schema:'eternyx-agent-intelligence-rehearsal-v2',mode:'offline-rehearsal',runKey,result,runDigest:runDigest(result),accounting:Object.freeze(accounting),
     simulatedAttempts:accounting.length,simulatedCostMicroUsd:unknown||result.status!=='completed'?null:0,externalDispatch:false,automaticFallback:false,retryAllowed:false,objectiveVerified:result.objectiveVerified===true});
  }finally{busy=false}
 }
 function inspectTurn(token,input){
  checkOpen();
  if(!exact(input,['runKey','step','maxCostMicroUsd'])||!Number.isInteger(input.step)||input.step<1||input.step>3)deny('AGENT_INTELLIGENCE_INPUT_DENIED');
  checkInput({runKey:input.runKey,maxCostMicroUsd:input.maxCostMicroUsd});
  return governance.inspect(token,{requestKey:turnKey(input.runKey,input.step),maxCostMicroUsd:0});
 }
 function close(){if(busy)deny('AGENT_INTELLIGENCE_BUSY');if(!closed){closed=true;governance.close()}}
 return Object.freeze({run,inspectTurn,close});
}
