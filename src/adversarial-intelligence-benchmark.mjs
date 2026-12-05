import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {solveDecision,verifyDecisionReport} from './cognitive-decision.mjs';
import {analyzeCausalModel,verifyCausalReport} from './causal-reasoning.mjs';
import {createNativeDataflow,verifyDataflowResult} from './native-dataflow.mjs';
const SUITE='eternyx-native-intelligence-v2';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scope={actor:'benchmark',tenant:'synthetic'};
const ratio=(n,d)=>{if(!d)return null;let a=n,b=d;while(b){const t=a%b;a=b;b=t;}return {numerator:String(n/a),denominator:String(d/a)};};
export function adversarialSuite(seed){
 if(typeof seed!=='string'||!/^[0-9a-f]{32}$/.test(seed))throw Error('BENCHMARK_INVALID_SEED');
 const inputs=Array.from({length:6},(_,i)=>{
  const b=createHash('sha256').update(SUITE+':'+seed+':'+i).digest();
  const options=Array.from({length:8},(_,j)=>({id:'o'+j,cost:1+b[j]%9,value:b[j+8]%15,required:j===0,dependsOn:j>0&&b[j+16]%2===0?['o'+(b[j+16]%j)]:[]}));
  const conflicts=[['o1','o3'],['o2','o5'],['o4','o7']];
  return {round:i+1,problem:{budget:5+b[24]%25,options,conflicts},p:1+b[25]%99,q:1+b[26]%99,values:[1+b[27],1+b[28],-1-b[29]],words:1+b[30]%7};
 });
 return {suite:SUITE,seed,inputs,suiteHash:hash({suite:SUITE,seed,inputs})};
}
// Independent small-instance oracle: materialize subsets, check each
// constraint by membership, then sort by the published tie rule. No engine
// validator, solver, receipt verifier, or report constructor is used here.
function oracle(problem){
 const options=[...problem.options].sort((a,b)=>a.id<b.id?-1:1);
 let sets=[[]];
 for(const o of options)sets=sets.concat(sets.map(s=>[...s,o]));
 const feasible=sets.flatMap(s=>{
  const ids=new Set(s.map(o=>o.id));
  if(options.some(o=>o.required&&!ids.has(o.id))||s.some(o=>o.dependsOn.some(d=>!ids.has(d)))||problem.conflicts.some(pair=>pair.every(id=>ids.has(id))))return [];
  const cost=s.reduce((n,o)=>n+o.cost,0),value=s.reduce((n,o)=>n+o.value,0);
  if(cost>problem.budget)return [];
  return [{selected:[...ids],cost,value,tie:options.reduce((n,o,i)=>n+(ids.has(o.id)?2**i:0),0)}];
 }).sort((a,b)=>b.value-a.value||a.cost-b.cost||a.tie-b.tie);
 return {feasibleCount:feasible.length,alternatives:feasible.slice(0,3).map(({tie,...v})=>v)};
}
const root=(id,p)=>({id,kind:'root',probabilityTrueBps:p*100});
const mech=(id,parents,table)=>({id,kind:'mechanism',parents,table});
const assign=(id,value)=>({id,value});
const lit=(id,tool,input)=>({id,kind:'literal',tool,input});
const derived=(id,tool,refs)=>({id,kind:'derived',tool,refs});
const ref=(taskId,field)=>({taskId,field});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
async function denied(fn,code){try{await fn();return false;}catch(e){return e.message===code;}}
function rehash(result){const {resultHash,...body}=result;return {...body,resultHash:hash(body)};}
export async function runAdversarialBenchmark({seed,consent}={}){
 if(consent!=='RUN_FIXED_SYNTHETIC_ADVERSARIAL_BENCHMARK')throw Error('BENCHMARK_CONSENT_REQUIRED');
 const suite=adversarialSuite(seed),rows=[];
 async function measure(round,domain,id,expected,fn){
  const start=performance.now();let observed=null,error=null;
  try{observed=await fn();}catch{error='ENGINE_OR_HARNESS_ERROR';}
  rows.push({round,domain,id,expected,observed,outcome:error?'error':same(expected,observed)?'pass':'fail',error,elapsedMs:Math.round((performance.now()-start)*1000)/1000});
 }
 for(const x of suite.inputs){
  const {round,problem,p,q,values,words}=x;
  const expected=oracle(problem);
  await measure(round,'optimization','dependency-conflict-search',{...expected,verified:true},()=>{
   const r=solveDecision(problem);return {feasibleCount:r.feasibleCount,alternatives:r.alternatives,verified:verifyDecisionReport(problem,r)};
  });
  await measure(round,'optimization','permutation-invariance',true,()=>{
   const reordered={...problem,options:[...problem.options].reverse(),conflicts:problem.conflicts.map(a=>[...a].reverse()).reverse()};
   return same(solveDecision(problem),solveDecision(reordered));
  });
  // OR mechanism. Independent analytic oracle: P(A or B) = p+q-pq;
  // under do(A=false), Y=B; factual evidence Y=true implies B subset Y.
  const union=100*p+100*q-p*q;
  const model={nodes:[root('A',p),root('B',q),mech('Y',['A','B'],[false,true,true,true])],evidence:[assign('Y',true)],interventions:[assign('A',false)],target:'Y'};
  await measure(round,'causal','unequal-root-counterfactual',{factual:ratio(union,10000),conditional:ratio(100*q,union),intervention:ratio(q,100),verified:true},()=>{
   const r=analyzeCausalModel(model);return {factual:r.factualProbability,conditional:r.counterfactualConditional,intervention:r.interventionalProbability,verified:verifyCausalReport(model,r)};
  });
  await measure(round,'causal','invalid-cycle-denial',true,()=>denied(()=>analyzeCausalModel({...model,nodes:[root('A',p),mech('B',['Y'],[false,true]),mech('Y',['B'],[false,true])]}),'CAUSAL_CYCLE'));
  const h=createNativeDataflow({mode:'local-rehearsal',scope});
  try{
   const plan={objective:'Seeded multi-stage analysis',tasks:[
    derived('final','math.summary',[ref('combined','sum'),ref('words','words')]),
    lit('first','math.sum',{values:values.slice(0,2)}),
    lit('words','text.stats',{text:Array(words).fill('sample').join(' ')}),
    lit('second','math.sum',{values:[values[2]]}),
    derived('combined','math.sum',[ref('first','sum'),ref('second','sum')])
   ]};
   const r=h.prepare(scope,{eventId:'valid',plan}),sum=values.reduce((a,b)=>a+b,0);
   let result=null;
   await measure(round,'dataflow','verified-three-stage-composition',{state:'completed',order:['first','words','second','combined','final'],resolved:[sum,words],output:{count:2,sum:sum+words,min:Math.min(sum,words),max:Math.max(sum,words)},verified:true},async()=>{
    const d=await h.execute(scope,approval(r));result=d.result;
    const last=result?.tasks.at(-1);return {state:d.state,order:result?.tasks.map(t=>t.id)??null,resolved:last?.task.input.values??null,output:last?.receipt.output??null,verified:verifyDataflowResult(r.manifest,result,scope)};
   });
   await measure(round,'adversarial','self-consistent-forged-downstream-denial',true,()=>{
    if(!result)return false;
    let fake=structuredClone(result);const last=fake.tasks.at(-1),v=[sum,words+1];
    last.task.input.values=v;last.receipt.inputHash=hash(last.task.input);
    last.receipt.output={count:2,sum:v[0]+v[1],min:Math.min(...v),max:Math.max(...v)};last.receipt.outputHash=hash(last.receipt.output);
    fake=rehash(fake);return !verifyDataflowResult(r.manifest,fake,scope);
   });
   await measure(round,'adversarial','forbidden-output-field-denial',true,()=>denied(()=>h.prepare(scope,{eventId:'forbidden',plan:{objective:'Invalid field',tasks:[lit('a','math.sum',{values:[1]}),derived('b','math.sum',[ref('a','constructor')])]}}),'DATAFLOW_INVALID_REFERENCE'));
   await measure(round,'adversarial','derived-boundary-denial',{state:'failed',error:'DATAFLOW_DERIVED_LIMIT',result:null},async()=>{
    const p=h.prepare(scope,{eventId:'overflow',plan:{objective:'Bounded downstream input',tasks:[lit('large','math.sum',{values:[1000000000,1]}),derived('next','math.sum',[ref('large','sum')])]}});
    const d=await h.execute(scope,approval(p));return {state:d.state,error:d.error,result:d.result};
   });
  }finally{h.close();}
 }
 const domains=['optimization','causal','dataflow','adversarial'].map(domain=>{
  const subset=rows.filter(r=>r.domain===domain);
  return {domain,total:subset.length,passed:subset.filter(r=>r.outcome==='pass').length,failed:subset.filter(r=>r.outcome==='fail').length,errors:subset.filter(r=>r.outcome==='error').length,elapsedMs:Math.round(subset.reduce((n,r)=>n+r.elapsedMs,0)*1000)/1000};
 });
 const passed=rows.filter(r=>r.outcome==='pass').length;
 const score={schema:'eternyx-adversarial-benchmark-v1',suite:SUITE,seed,suiteHash:suite.suiteHash,total:rows.length,passed,allPassed:passed===rows.length,rows:rows.map(({elapsedMs,...r})=>r),modelUsed:false,externalActions:false,generalIntelligenceMeasured:false};
 return {...score,scoreHash:hash(score),rows,domains,environment:{node:process.version,platform:process.platform,arch:process.arch},timingIncludesHarness:true};
}
