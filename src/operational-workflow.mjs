import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createCollectiveReview,verifyCollectiveReport} from './collective-review.mjs';
import {solveDecision,verifyDecisionReport} from './cognitive-decision.mjs';
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const deny=code=>{throw Error(code);};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function prepare(scope,input){
 if(!exact(input,['snapshots','allocation']))deny('INVALID_WORKFLOW_INPUT');
 const p=input.allocation;
 if(!exact(p,['budget','highCost','normalCost','highValue','normalValue','requireHigh'])||
 !integer(p.budget,0,100000)||!integer(p.highCost,1,100000)||!integer(p.normalCost,1,100000)||
 !integer(p.highValue,0,100000)||!integer(p.normalValue,0,100000)||typeof p.requireHigh!=='boolean')deny('INVALID_WORKFLOW_ALLOCATION');
 const allocation={budget:p.budget,highCost:p.highCost,normalCost:p.normalCost,highValue:p.highValue,normalValue:p.normalValue,requireHigh:p.requireHigh};
 // Inner reviews are deterministic helpers. Outer approval is the authority.
 const collective=createCollectiveReview({mode:'offline-review',scope,input:input.snapshots,clock:()=>0});
 const manifest={schema:'eternyx-workflow-review-v1',collective:collective.review().manifest,allocation};
 return {manifest,collective};
}
function calculate({manifest,collective}){
 const report=collective.analyze('APPROVE '+collective.review().reviewHash);
 if(!verifyCollectiveReport(manifest.collective.scope,manifest.collective.evidence,report))deny('WORKFLOW_EVIDENCE_DENIED');
 const a=manifest.allocation;
 // Each evidence-backed draft group is one option; no invented tasks.
 const problem={budget:a.budget,options:report.drafts.map(d=>({id:d.id,cost:d.priority===2?a.highCost:a.normalCost,value:d.priority===2?a.highValue:a.normalValue,required:d.priority===2&&a.requireHigh,dependsOn:[]})),conflicts:[]};
 let decision=null;
 if(problem.options.length){
  decision=solveDecision(problem);
  if(!verifyDecisionReport(problem,decision))deny('WORKFLOW_DECISION_DENIED');
 }
 const chosen=new Set(decision?.best?.selected??[]);
 const selected=report.drafts.filter(d=>chosen.has(d.id)),deferred=report.drafts.filter(d=>!chosen.has(d.id));
 const body={schema:'eternyx-workflow-result-v1',reviewHash:hash(manifest),scope:manifest.collective.scope,
  state:!decision?'no_follow_up_in_supplied_checks':decision.best?'draft_plan_ready':'infeasible',
  collective:report,allocation:a,problem,decision,selected,deferred,
  selectedCount:selected.length,deferredCount:deferred.length,
  remainingBudget:decision?decision.remainingBudget:a.budget,
  dispatchAuthorized:false,externalActions:false,modelUsed:false,productionReady:false};
 return {...body,resultHash:hash(body)};
}
export function createOperationalWorkflow({mode='locked',scope,input,clock=Date.now}={}){
 if(mode!=='offline-review')deny('WORKFLOW_LOCKED');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 const p=prepare(scope,input),reviewHash=hash(p.manifest);
 let last=-1,state='awaiting_review';
 function now(){const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 const expiresAt=now()+300000;
 function refresh(){if(state==='awaiting_review'&&now()>=expiresAt)state='expired';}
 function review(){refresh();return structuredClone({state,manifest:p.manifest,reviewHash,expiresAt});}
 function analyze(confirmation){
  refresh();if(state!=='awaiting_review')deny('WORKFLOW_INACTIVE');
  if(confirmation!=='APPROVE '+reviewHash)deny('WORKFLOW_APPROVAL_REQUIRED');
  state='running';try{const r=calculate(p);state='completed';return structuredClone(r);}catch{state='failed';deny('WORKFLOW_ANALYSIS_FAILED');}
 }
 function cancel(){refresh();if(state!=='awaiting_review')deny('WORKFLOW_INACTIVE');state='cancelled';}
 return Object.freeze({review,analyze,cancel});
}
export function verifyOperationalWorkflow(scope,input,result){
 try{return isDeepStrictEqual(calculate(prepare(scope,input)),result);}catch{return false;}
}
