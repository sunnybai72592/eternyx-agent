import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {mkdtempSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {solveDecision,verifyDecisionReport} from './cognitive-decision.mjs';
import {analyzeCausalModel,verifyCausalReport} from './causal-reasoning.mjs';
import {openMemoryStore} from './memory.mjs';
import {openDurableAdaptiveMissions,verifyDurableAdaptiveResult} from './durable-knowledge-missions.mjs';
const SUITE='eternyx-native-intelligence-v1';
const CONSENT='RUN_FIXED_SYNTHETIC_NATIVE_BENCHMARK';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scope={actor:'benchmark',tenant:'synthetic'};
const approval=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const ratio=(n,d=1)=>{let a=n,b=d;while(b){const t=a%b;a=b;b=t;}return {numerator:String(n/a),denominator:String(d/a)};};
function cases(seed){
 if(typeof seed!=='string'||!/^[a-f0-9]{32}$/.test(seed))throw Error('BENCHMARK_INVALID_SEED');
 return Array.from({length:4},(_,i)=>{
  const bytes=createHash('sha256').update(SUITE+':'+seed+':'+i).digest();
  const a=bytes[0]+1,b=bytes[1]+1,c=-(bytes[2]+1),cost=bytes[3]%9+1,utility=bytes[4]+1,p=bytes[5]%99+1;
  return {round:i+1,values:[a,b,c],cost,utility,p,label:'sample-'+bytes.subarray(6,10).toString('hex')};
 });
}
export function nativeBenchmarkSuite(seed){const inputs=cases(seed);return {suite:SUITE,seed,inputs,suiteHash:hash({suite:SUITE,seed,inputs})};}
function decisionFor(x){
 return {budget:1+x.cost,options:[
  {id:'foundation',cost:1,value:1,required:true,dependsOn:[]},
  {id:'analysis',cost:x.cost,value:x.utility,required:false,dependsOn:['foundation']},
  {id:'alternative',cost:x.cost+1,value:x.utility+100,required:false,dependsOn:[]}
 ],conflicts:[]};
}
function causalFor(x){
 return {nodes:[{id:'A',kind:'root',probabilityTrueBps:x.p*100},{id:'B',kind:'root',probabilityTrueBps:5000},{id:'Y',kind:'mechanism',parents:['A','B'],table:[false,true,true,false]}],evidence:[{id:'Y',value:true}],interventions:[{id:'A',value:false}],target:'Y'};
}
async function denied(fn,message){try{await fn();return false;}catch(e){return e.message===message;}}
export async function runNativeBenchmark({seed,consent}={}){
 if(consent!==CONSENT)throw Error('BENCHMARK_CONSENT_REQUIRED');
 const suite=nativeBenchmarkSuite(seed),rows=[];
 async function measure(round,domain,id,expected,fn){
  const start=performance.now();let observed=null,error=null;
  try{observed=await fn();}catch{error='ENGINE_OR_HARNESS_ERROR';}
  rows.push({round,domain,id,expected,observed,outcome:error?'error':same(expected,observed)?'pass':'fail',error,elapsedMs:Math.round((performance.now()-start)*1000)/1000});
 }
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'eternyx-native-benchmark-'));
 try{
  for(const x of suite.inputs){
   const {round,values,cost,utility,p,label}=x;
   const problem=decisionFor(x),best={selected:['analysis','foundation'],cost:cost+1,value:utility+1};
   await measure(round,'optimization','feasible-decision',{best,feasibleCount:2,verified:true},()=>{
    const r=solveDecision(problem);return {best:r.best,feasibleCount:r.feasibleCount,verified:verifyDecisionReport(problem,r)};
   });
   await measure(round,'optimization','infeasible-decision',{state:'infeasible',best:null,verified:true},()=>{
    const q={...problem,budget:0},r=solveDecision(q);return {state:r.state,best:r.best,verified:verifyDecisionReport(q,r)};
   });
   const causal=causalFor(x);
   await measure(round,'causal','weighted-counterfactual',{evidence:ratio(1,2),intervention:ratio(1,2),counterfactual:ratio(100-p,100),verified:true},()=>{
    const r=analyzeCausalModel(causal);return {evidence:r.evidenceProbability,intervention:r.interventionalProbability,counterfactual:r.counterfactualConditional,verified:verifyCausalReport(causal,r)};
   });
   await measure(round,'causal','impossible-evidence',{state:'impossible_under_model',conditional:null,intervention:ratio(1)},()=>{
    const r=analyzeCausalModel({nodes:[{id:'X',kind:'root',probabilityTrueBps:0}],evidence:[{id:'X',value:true}],interventions:[{id:'X',value:true}],target:'X'});
    return {state:r.evidenceState,conditional:r.counterfactualConditional,intervention:r.interventionalProbability};
   });
   let memory=null,missions=null;
   try{
    memory=openMemoryStore(join(dir,'memory-'+round+'.sqlite'));
    const records=memory.scope(scope),a=records.save({kind:'knowledge',title:'Synthetic quantities',body:JSON.stringify({type:'integer-series',unit:'items',values})});
    const b=records.save({kind:'note',title:'Synthetic text',body:label+' '+label}),c=records.save({kind:'note',title:'Deferred record',body:'deferred'});
    const candidate=(id,goal,r,cost,value,required,dependsOn,query)=>({id,goal,refs:[{id:r.id,revision:r.revision}],cost,value,required,dependsOn,query});
    const input={eventId:'benchmark',objective:'Synthetic allocation and verified analysis',candidates:[
     candidate('foundation','numeric_summary',a,1,1,true,[],null),
     candidate('analysis','literal_search',b,cost,utility,false,['foundation'],label),
     candidate('alternative','text_profile',c,cost+1,utility+100,false,[],null)
    ],budget:cost+1,conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
    const path=join(dir,'mission-'+round+'.sqlite'),open=()=>openDurableAdaptiveMissions(path,{mode:'offline-review',memoryStore:memory,scope});
    missions=open();let prepared=missions.prepare(input);
    await measure(round,'authorization','wrong-approval',{denied:true,state:'awaiting_review',result:null},async()=>{
     const ok=await denied(()=>missions.execute({...approval(prepared),confirmation:'wrong'}),'DURABLE_KNOWLEDGE_APPROVAL');
     const r=missions.inspect(prepared.eventId);return {denied:ok,state:r.state,result:r.result};
    });
    await measure(round,'execution','persistent-adaptive-mission',{state:'completed',selected:['analysis','foundation'],cost:cost+1,value:utility+1,summary:{count:3,sum:values[0]+values[1]+values[2],min:values[2],max:Math.max(values[0],values[1])},literalCount:2,verified:true,reopened:true,workerReceipts:true},async()=>{
     missions.close();missions=open();const reopened=same(missions.inspect(prepared.eventId),prepared);
     const r=await missions.execute(approval(prepared)),a=r.result?.missionResult,tasks=a?.missionResult.tasks??[];
     return {state:r.state,selected:a?.selectedIds??null,cost:a?.allocatedCost??null,value:a?.allocatedValue??null,summary:tasks.find(t=>t.id==='foundation--summary')?.receipt.output??null,literalCount:tasks.find(t=>t.id==='analysis--source-1')?.receipt.output.count??null,verified:verifyDurableAdaptiveResult(r.manifest,r.result),reopened,workerReceipts:tasks.length===2&&tasks.every(t=>t.threadId>0&&t.state==='verified')};
    });
    await measure(round,'authorization','terminal-replay',{denied:true,state:'completed'},async()=>{
     const ok=await denied(()=>missions.execute(approval(prepared)),'DURABLE_KNOWLEDGE_INACTIVE');return {denied:ok,state:missions.inspect(prepared.eventId).state};
    });
    await measure(round,'authorization','stale-deferred-evidence',{state:'invalidated',result:null},async()=>{
     prepared=missions.prepare({...input,eventId:'stale'});
     records.update(c.id,c.revision,{kind:'note',title:c.title,body:'changed'});
     const d=await missions.execute(approval(prepared));return {state:d.state,result:d.result};
    });
   }finally{try{missions?.close();}finally{memory?.close();}}
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
 const domains=['optimization','causal','execution','authorization'].map(domain=>{
  const subset=rows.filter(r=>r.domain===domain),passed=subset.filter(r=>r.outcome==='pass').length;
  return {domain,total:subset.length,passed,failed:subset.filter(r=>r.outcome==='fail').length,errors:subset.filter(r=>r.outcome==='error').length,elapsedMs:Math.round(subset.reduce((s,r)=>s+r.elapsedMs,0)*1000)/1000};
 });
 const passed=rows.filter(r=>r.outcome==='pass').length;
 // Timing and environment are explicitly excluded from the reproducible score hash.
 const score={schema:'eternyx-native-benchmark-result-v1',suite:SUITE,seed,suiteHash:suite.suiteHash,total:rows.length,passed,allPassed:passed===rows.length,rows:rows.map(({elapsedMs,...r})=>r),modelUsed:false,externalActions:false,generalIntelligenceMeasured:false};
 return {...score,scoreHash:hash(score),rows,domains,environment:{node:process.version,platform:process.platform,arch:process.arch},timingIncludesHarness:true};
}
