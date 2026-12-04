import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {solveDecision,verifyDecisionReport,validateDecisionProblem} from './cognitive-decision.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(v);
const integer=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
function normalize(input){
 if(!exact(input,['baseline','scenarios'])||!Array.isArray(input.scenarios)||input.scenarios.length<1||input.scenarios.length>5)deny('COUNTERFACTUAL_INVALID_PROBLEM');
 validateDecisionProblem(input.baseline);
 const b=input.baseline,options=b.options.map(o=>({id:o.id,cost:o.cost,value:o.value,required:o.required,dependsOn:[...o.dependsOn].sort(cmp)})).sort((a,b)=>cmp(a.id,b.id));
 const baseline={budget:b.budget,options,conflicts:b.conflicts.map(p=>[...p].sort(cmp)).sort((a,b)=>cmp(a[0],b[0])||cmp(a[1],b[1]))};
 const ids=new Set(['baseline']),optionIds=new Set(options.map(o=>o.id)),scenarios=[];
 for(const s of input.scenarios){
  if(!exact(s,['id','budget','overrides'])||!label(s.id)||ids.has(s.id)||!integer(s.budget,0,100000)||!Array.isArray(s.overrides)||s.overrides.length>options.length)deny('COUNTERFACTUAL_INVALID_SCENARIO');
  ids.add(s.id);const seen=new Set(),overrides=[];
  for(const o of s.overrides){
   if(!exact(o,['id','cost','value'])||!optionIds.has(o.id)||seen.has(o.id)||!integer(o.cost,1,100000)||!integer(o.value,0,100000))deny('COUNTERFACTUAL_INVALID_OVERRIDE');
   seen.add(o.id);overrides.push({id:o.id,cost:o.cost,value:o.value});
  }
  scenarios.push({id:s.id,budget:s.budget,overrides:overrides.sort((a,b)=>cmp(a.id,b.id))});
 }
 return {baseline,scenarios:scenarios.sort((a,b)=>cmp(a.id,b.id))};
}
// Shared validation only; independent solvers implement their own search.
export function normalizeCounterfactualProblem(input){return normalize(input);}
function worlds(p){
 return [{id:'baseline',problem:p.baseline},...p.scenarios.map(s=>{
  const changes=new Map(s.overrides.map(o=>[o.id,o]));
  return {id:s.id,problem:{budget:s.budget,options:p.baseline.options.map(o=>({...o,...changes.get(o.id)})),conflicts:p.baseline.conflicts}};
 })];
}
function scenarioResults(ws){
 return ws.map(w=>{
  const report=solveDecision(w.problem);
  if(!verifyDecisionReport(w.problem,report))deny('COUNTERFACTUAL_SCENARIO_VERIFICATION');
  return {id:w.id,problemHash:report.problemHash,state:report.state,optimal:report.best,feasibleCount:report.feasibleCount};
 });
}
function evaluate(ws,results,selected){
 const set=new Set(selected);
 return ws.map((w,i)=>{
  const p=w.problem,chosen=p.options.filter(o=>set.has(o.id));
  const cost=chosen.reduce((n,o)=>n+o.cost,0),value=chosen.reduce((n,o)=>n+o.value,0);
  const feasible=cost<=p.budget&&p.options.every(o=>!o.required||set.has(o.id))&&chosen.every(o=>o.dependsOn.every(id=>set.has(id)))&&!p.conflicts.some(([a,b])=>set.has(a)&&set.has(b));
  return {id:w.id,cost,value,feasible,regret:feasible&&results[i].optimal!==null?results[i].optimal.value-value:null};
 });
}
function compare(p,ws,results){
 const options=p.baseline.options,n=options.length,top=[];let commonFeasibleCount=0;
 // All hard prerequisites/conflicts/required flags remain identical in every
 // world. Only supplied budget, cost and value assumptions may change.
 for(let mask=0;mask<2**n;mask++){
  const selected=options.filter((_,i)=>mask&(1<<i)).map(o=>o.id);
  const outcomes=evaluate(ws,results,selected);
  if(outcomes.some(x=>!x.feasible))continue;
  commonFeasibleCount++;
  const candidate={mask,selected,maxRegret:Math.max(...outcomes.map(x=>x.regret)),worstValue:Math.min(...outcomes.map(x=>x.value)),maxCost:Math.max(...outcomes.map(x=>x.cost)),outcomes};
  top.push(candidate);top.sort((a,b)=>a.maxRegret-b.maxRegret||b.worstValue-a.worstValue||a.maxCost-b.maxCost||a.mask-b.mask);if(top.length>3)top.pop();
 }
 return {commonFeasibleCount,alternatives:top.map(({mask,...rest})=>rest)};
}
export function analyzeCounterfactuals(input){
 const p=normalize(input),ws=worlds(p),scenarios=scenarioResults(ws),common=compare(p,ws,scenarios);
 const baselinePlan=scenarios[0].optimal;
 return {schema:'eternyx-counterfactual-v1',problemHash:hash(p),state:common.commonFeasibleCount?'robust_plan_available':'no_common_feasible_plan',scenarioCount:ws.length,candidateSubsets:2**p.baseline.options.length,scenarios,baselineOutcomes:baselinePlan?evaluate(ws,scenarios,baselinePlan.selected):null,...common,best:common.alternatives[0]??null,ranking:'minimax_regret_then_maximin_value_then_minimax_cost',assumptionsOnly:true,modelUsed:false,externalActions:false};
}
export function verifyCounterfactualReport(input,report){try{return isDeepStrictEqual(analyzeCounterfactuals(input),report);}catch{return false;}}
export function createCounterfactualReview({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COUNTERFACTUAL_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('COUNTERFACTUAL_INVALID_SCOPE');
 const owner={actor:scope.actor,tenant:scope.tenant};let last=-1,record=null;
 const now=()=>{const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('COUNTERFACTUAL_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(record);
 function refresh(){if(record?.state==='awaiting_review'&&now()>=record.expiresAt)record.state='expired';}
 function prepare(input){
  if(record)deny('COUNTERFACTUAL_ALREADY_USED');
  const problem=normalize(input),t=now(),manifest={schema:'eternyx-counterfactual-review-v1',scope:owner,problem,externalActions:false};
  record={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 function execute(req){
  refresh();if(record?.state!=='awaiting_review')deny('COUNTERFACTUAL_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==record.id||req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('COUNTERFACTUAL_APPROVAL_REQUIRED');
  record.state='running';
  try{const report=analyzeCounterfactuals(record.manifest.problem);
   if(!verifyCounterfactualReport(record.manifest.problem,report))deny('COUNTERFACTUAL_VERIFICATION');
   const body={schema:'eternyx-counterfactual-receipt-v1',reviewHash:record.reviewHash,report};record.result={...body,resultHash:hash(body)};record.state='completed';
  }catch{record.state='failed';record.result=null;}
  return view();
 }
 function cancel(){refresh();if(record?.state!=='awaiting_review')deny('COUNTERFACTUAL_INACTIVE');record.state='cancelled';return view();}
 function verifyReceipt(receipt){
  if(record?.state!=='completed')return false;
  try{const report=analyzeCounterfactuals(record.manifest.problem),body={schema:'eternyx-counterfactual-receipt-v1',reviewHash:record.reviewHash,report};return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});}catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt});
}
