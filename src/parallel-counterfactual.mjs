import {Worker} from 'node:worker_threads';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {normalizeCounterfactualProblem,analyzeCounterfactuals} from './counterfactual-intelligence.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const better=(a,b)=>!b||a.value>b.value||(a.value===b.value&&(a.cost<b.cost||(a.cost===b.cost&&a.mask<b.mask)));
const rank=(a,b)=>a.maxRegret-b.maxRegret||b.worstValue-a.worstValue||a.maxCost-b.maxCost||a.mask-b.mask;
async function runWorkers(p,{signal,timeoutMs}){
 signal?.throwIfAborted();
 const workers=[];let timer,abort;
 try{
  const tasks=[0,1].map(shard=>{
   const w=new Worker(new URL('./counterfactual-search-worker.mjs',import.meta.url),{workerData:{problem:p,shard},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16,stackSizeMb:4}});
   workers.push(w);
   return new Promise((resolve,reject)=>{
    w.once('message',resolve);w.once('error',reject);
    w.once('exit',code=>reject(Error('PARALLEL_COUNTERFACTUAL_EARLY_EXIT_'+code)));
   });
  });
  const guard=new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Error('PARALLEL_COUNTERFACTUAL_TIMEOUT')),timeoutMs);
   abort=()=>reject(Error('PARALLEL_COUNTERFACTUAL_CANCELLED'));
   signal?.addEventListener('abort',abort,{once:true});
   if(signal?.aborted)abort();
  });
  return await Promise.race([Promise.all(tasks),guard]);
 }finally{
  clearTimeout(timer);if(abort)signal?.removeEventListener('abort',abort);
  await Promise.all(workers.map(w=>w.terminate()));
 }
}
function combine(p,parts){
 const opts=p.baseline.options,ids=['baseline',...p.scenarios.map(s=>s.id)],half=2**(opts.length-1);
 const selected=mask=>opts.filter((_,i)=>Math.floor(mask/2**i)%2===1).map(o=>o.id);
 if(parts.length!==2||parts[0].threadId===parts[1].threadId||parts.some((x,i)=>x.shard!==i||!Number.isSafeInteger(x.threadId)||x.threadId<1||x.visited!==half||x.perWorld.length!==ids.length||x.common.length>half))deny('PARALLEL_COUNTERFACTUAL_COVERAGE');
 const perWorld=ids.map((id,i)=>{
  const a=parts[0].perWorld[i],b=parts[1].perWorld[i];
  const best=a.best&&better(a.best,b.best)?a.best:b.best;
  return {id,count:a.count+b.count,best,optimal:best?{selected:selected(best.mask),cost:best.cost,value:best.value}:null};
 });
 const seen=new Set(),top=[];let commonFeasibleCount=0;
 for(const part of parts)for(const c of part.common){
  if(!Number.isSafeInteger(c.mask)||c.mask<0||c.mask>=2**opts.length||c.mask%2!==part.shard||seen.has(c.mask)||c.costs.length!==ids.length||c.values.length!==ids.length)deny('PARALLEL_COUNTERFACTUAL_COVERAGE');
  seen.add(c.mask);commonFeasibleCount++;
  const outcomes=ids.map((id,i)=>{
   if(!perWorld[i].best)deny('PARALLEL_COUNTERFACTUAL_INCONSISTENT');
   return {id,cost:c.costs[i],value:c.values[i],feasible:true,regret:perWorld[i].best.value-c.values[i]};
  });
  top.push({mask:c.mask,selected:selected(c.mask),maxRegret:Math.max(...outcomes.map(x=>x.regret)),worstValue:Math.min(...c.values),maxCost:Math.max(...c.costs),outcomes});
  top.sort(rank);if(top.length>3)top.pop();
 }
 return {perWorld:perWorld.map(({id,count,optimal})=>({id,count,optimal})),commonFeasibleCount,alternatives:top.map(({mask,...rest})=>rest)};
}
// Trusted offline mathematical API. No external execution or model use.
// Both workers are terminated before returning, including timeout and abort.
export async function analyzeParallelCounterfactuals(input,{signal,timeoutMs=15000}={}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000)deny('PARALLEL_COUNTERFACTUAL_INVALID_TIMEOUT');
 const p=normalizeCounterfactualProblem(input);
 const parts=await runWorkers(p,{signal,timeoutMs});
 signal?.throwIfAborted();
 const independent=combine(p,parts);
 const report=analyzeCounterfactuals(p);
 if(!isDeepStrictEqual(independent.perWorld,report.scenarios.map(s=>({id:s.id,count:s.feasibleCount,optimal:s.optimal})))||independent.commonFeasibleCount!==report.commonFeasibleCount||!isDeepStrictEqual(independent.alternatives,report.alternatives))deny('PARALLEL_COUNTERFACTUAL_SOLVER_DISAGREEMENT');
 return {schema:'eternyx-parallel-counterfactual-v1',report,verification:{algorithms:['sequential-bitmask','parallel-recursive-incremental'],workers:2,shards:parts.map(x=>({shard:x.shard,visited:x.visited})),scenarioOptimaAgree:true,commonFeasibilityAgree:true,robustRankingAgrees:true},externalActions:false,modelUsed:false};
}
export function createParallelCounterfactualReview({mode='locked',scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('PARALLEL_COUNTERFACTUAL_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||typeof clock!=='function')deny('PARALLEL_COUNTERFACTUAL_INVALID_SCOPE');
 const owner={actor:scope.actor,tenant:scope.tenant};let last=-1,record=null,controller=null;
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0||t>Number.MAX_SAFE_INTEGER-300000||t<last)deny('PARALLEL_COUNTERFACTUAL_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(record);
 function refresh(){if(record?.state==='awaiting_review'&&now()>=record.expiresAt)record.state='expired';}
 function prepare(input){
  if(record)deny('PARALLEL_COUNTERFACTUAL_ALREADY_USED');
  const problem=normalizeCounterfactualProblem(input),t=now();
  const manifest={schema:'eternyx-parallel-counterfactual-review-v1',scope:owner,problem,externalActions:false};
  record={id:randomUUID(),manifest,reviewHash:hash(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 async function execute(req){
  refresh();if(record?.state!=='awaiting_review')deny('PARALLEL_COUNTERFACTUAL_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==record.id||req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('PARALLEL_COUNTERFACTUAL_APPROVAL_REQUIRED');
  record.state='running';controller=new AbortController();
  try{
   const result=await analyzeParallelCounterfactuals(record.manifest.problem,{signal:controller.signal});
   if(controller.signal.aborted){record.state='cancelled';return view();}
   const body={schema:'eternyx-parallel-counterfactual-receipt-v1',reviewHash:record.reviewHash,result};
   record.result={...body,resultHash:hash(body)};record.state='completed';
  }catch{record.state=controller.signal.aborted?'cancelled':'failed';record.result=null;}
  finally{controller=null;}
  return view();
 }
 function cancel(){refresh();if(record?.state==='running'){controller.abort();return view();}if(record?.state!=='awaiting_review')deny('PARALLEL_COUNTERFACTUAL_INACTIVE');record.state='cancelled';return view();}
 async function verifyReceipt(receipt){
  if(record?.state!=='completed')return false;
  try{
   const result=await analyzeParallelCounterfactuals(record.manifest.problem);
   const body={schema:'eternyx-parallel-counterfactual-receipt-v1',reviewHash:record.reviewHash,result};
   return isDeepStrictEqual(receipt,{...body,resultHash:hash(body)});
  }catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt});
}
