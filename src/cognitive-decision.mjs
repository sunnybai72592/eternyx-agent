import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cmp=(a,b)=>a<b?-1:a>b?1:0;
function normalize(p){
 if(!exact(p,['budget','options','conflicts'])||!integer(p.budget,0,100000)||!Array.isArray(p.options)||p.options.length<1||p.options.length>14||!Array.isArray(p.conflicts)||p.conflicts.length>91)deny('INVALID_DECISION_PROBLEM');
 const ids=new Set(),options=[];
 for(const o of p.options){
  if(!exact(o,['id','cost','value','required','dependsOn'])||!label(o.id)||ids.has(o.id)||!integer(o.cost,1,100000)||!integer(o.value,0,100000)||typeof o.required!=='boolean'||!Array.isArray(o.dependsOn)||o.dependsOn.length>13||!Array.from(o.dependsOn).every(label)||new Set(o.dependsOn).size!==o.dependsOn.length)deny('INVALID_DECISION_OPTION');
  ids.add(o.id);options.push({id:o.id,cost:o.cost,value:o.value,required:o.required,dependsOn:[...o.dependsOn].sort(cmp)});
 }
 options.sort((a,b)=>cmp(a.id,b.id));
 const byId=new Map(options.map(o=>[o.id,o])),active=new Set(),visited=new Set(),order=[];
 function visit(id){
  if(active.has(id))deny('DECISION_DEPENDENCY_CYCLE');
  if(visited.has(id))return;
  if(!byId.has(id))deny('DECISION_UNKNOWN_DEPENDENCY');
  active.add(id);for(const dep of byId.get(id).dependsOn)visit(dep);active.delete(id);visited.add(id);order.push(id);
 }
 for(const o of options)visit(o.id);
 const pairs=new Set(),conflicts=[];
 for(const pair of p.conflicts){
  if(!Array.isArray(pair)||pair.length!==2||!Array.from(pair).every(v=>label(v)&&ids.has(v))||pair[0]===pair[1])deny('INVALID_DECISION_CONFLICT');
  const sorted=[...pair].sort(cmp),key=JSON.stringify(sorted);if(pairs.has(key))deny('INVALID_DECISION_CONFLICT');pairs.add(key);conflicts.push(sorted);
 }
 conflicts.sort((a,b)=>cmp(a[0],b[0])||cmp(a[1],b[1]));
 return {problem:{budget:p.budget,options,conflicts},order};
}
export function validateDecisionProblem(problem){normalize(problem);return true;}
// Higher value, lower cost, then canonical ID-subset mask. Top three distinct
// feasible selections, including an empty plan when feasible.
function collector(options){
 let count=0;const top=[];
 return {add(mask,cost,value){count++;top.push({mask,cost,value});top.sort((a,b)=>b.value-a.value||a.cost-b.cost||a.mask-b.mask);if(top.length>3)top.pop();},result(){return {feasibleCount:count,alternatives:top.map(({mask,cost,value})=>({selected:options.filter((_,i)=>mask&(1<<i)).map(o=>o.id),cost,value}))};}};
}
// Strategy A: full bitmask enumeration. Checks every subset independently.
function enumerate(p){
 const n=p.options.length,index=new Map(p.options.map((o,i)=>[o.id,i])),bits=id=>1<<index.get(id);
 const requirements=p.options.map(o=>o.dependsOn.reduce((m,id)=>m|bits(id),0));
 const mandatory=p.options.reduce((m,o,i)=>o.required?m|(1<<i):m,0),conflicts=p.conflicts.map(([a,b])=>bits(a)|bits(b)),out=collector(p.options);
 for(let mask=0;mask<(1<<n);mask++){
  if((mask&mandatory)!==mandatory||conflicts.some(c=>(mask&c)===c))continue;
  let valid=true,cost=0,value=0;
  for(let i=0;i<n;i++)if(mask&(1<<i)){
   if((mask&requirements[i])!==requirements[i]){valid=false;break;}
   cost+=p.options[i].cost;value+=p.options[i].value;
   if(cost>p.budget){valid=false;break;}
  }
  if(valid)out.add(mask,cost,value);
 }
 return out.result();
}
// Strategy B: dependency-ordered recursive search with budget/conflict pruning.
// Uses selected ID sets rather than bitmask feasibility tests.
function search(p,order){
 const index=new Map(p.options.map((o,i)=>[o.id,i])),byId=new Map(p.options.map(o=>[o.id,o])),selected=new Set(),out=collector(p.options);
 const blocked=new Map(p.options.map(o=>[o.id,new Set()]));
 for(const [a,b] of p.conflicts){blocked.get(a).add(b);blocked.get(b).add(a);}
 function walk(i,cost,value,mask){
  if(i===order.length){out.add(mask,cost,value);return;}
  const o=byId.get(order[i]);
  if(!o.required)walk(i+1,cost,value,mask);
  if(cost+o.cost<=p.budget&&o.dependsOn.every(id=>selected.has(id))&&![...blocked.get(o.id)].some(id=>selected.has(id))){
   selected.add(o.id);walk(i+1,cost+o.cost,value+o.value,mask|(1<<index.get(o.id)));selected.delete(o.id);
  }
 }
 walk(0,0,0,0);return out.result();
}
function report(p,r){
 const best=r.alternatives[0]??null;
 return {schema:'eternyx-cognitive-decision-v1',problemHash:hash(p),state:best?'optimal_for_supplied_constraints':'infeasible',candidateSubsets:2**p.options.length,feasibleCount:r.feasibleCount,alternatives:r.alternatives,best,remainingBudget:best?p.budget-best.cost:null,strategiesAgree:true,modelUsed:false,externalActions:false};
}
export function solveDecision(problem){
 const {problem:p,order}=normalize(problem),a=enumerate(p),b=search(p,order);
 if(!isDeepStrictEqual(a,b))deny('DECISION_STRATEGY_DISAGREEMENT');
 return report(p,a);
}
export function verifyDecisionReport(problem,result){
 try{const {problem:p}=normalize(problem);return isDeepStrictEqual(report(p,enumerate(p)),result);}catch{return false;}
}
