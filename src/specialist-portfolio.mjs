import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createKnowledgePlanner} from './knowledge-planner.mjs';
import {createKnowledgeMissionController,verifyKnowledgeMissionResult} from './knowledge-mission.mjs';
import {CONTEXT_CONSENT} from './contextual-memory.mjs';
import {validateDecisionProblem} from './cognitive-decision.mjs';
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=(v,max=24)=>typeof v==='string'&&v.length<=max&&/^[A-Za-z0-9_-]+$/.test(v);
const int=(v,a,b)=>Number.isSafeInteger(v)&&v>=a&&v<=b;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny=c=>{throw Error(c);};
const TTL=300000;
const catalog=[
 {id:'quantitative',goals:['numeric_summary'],tools:['math.summary']},
 {id:'tabular',goals:['column_totals'],tools:['data.columnTotals']},
 {id:'linguistic',goals:['text_profile','literal_search'],tools:['text.stats','text.find']}
];
export function specialistCatalog(){return structuredClone(catalog);}
function validatePolicy(p){
 if(!exact(p,['budget','taskLimit','specialistLimits'])||!int(p.budget,0,100000)||!int(p.taskLimit,1,8)||!exact(p.specialistLimits,catalog.map(s=>s.id))||!Object.values(p.specialistLimits).every(v=>int(v,0,8)))deny('SPECIALIST_POLICY');
}
function decide(candidates,policy,conflicts){
 validatePolicy(policy);
 if(!Array.isArray(candidates)||candidates.length<1||candidates.length>4)deny('SPECIALIST_CANDIDATES');
 const options=candidates.map(c=>({id:c.id,cost:c.cost,value:c.value,required:c.required,dependsOn:c.dependsOn}));
 validateDecisionProblem({budget:policy.budget,options,conflicts});
 const ordered=[...candidates].sort((a,b)=>a.id<b.id?-1:1);
 for(const c of ordered)if(!label(c.id)||!int(c.taskCount,1,3)||!catalog.some(s=>s.id===c.specialist))deny('SPECIALIST_CANDIDATE');
 const feasible=[],rejections={required:0,dependency:0,conflict:0,budget:0,taskLimit:0,specialistLimit:0};
 for(let mask=0;mask<2**ordered.length;mask++){
  const chosen=ordered.filter((_,i)=>mask&(1<<i)),ids=new Set(chosen.map(c=>c.id));
  if(ordered.some(c=>c.required&&!ids.has(c.id))){rejections.required++;continue;}
  if(chosen.some(c=>c.dependsOn.some(d=>!ids.has(d)))){rejections.dependency++;continue;}
  if(conflicts.some(pair=>pair.every(id=>ids.has(id)))){rejections.conflict++;continue;}
  const cost=chosen.reduce((s,c)=>s+c.cost,0),value=chosen.reduce((s,c)=>s+c.value,0),tasks=chosen.reduce((s,c)=>s+c.taskCount,0);
  const usage=Object.fromEntries(catalog.map(s=>[s.id,chosen.filter(c=>c.specialist===s.id).reduce((n,c)=>n+c.taskCount,0)]));
  if(cost>policy.budget){rejections.budget++;continue;}
  if(tasks>policy.taskLimit){rejections.taskLimit++;continue;}
  if(catalog.some(s=>usage[s.id]>policy.specialistLimits[s.id])){rejections.specialistLimit++;continue;}
  feasible.push({mask,selected:[...ids],cost,value,tasks,usage});
 }
 // Stable priority: maximize supplied utility, then minimize cost and actual
 // compiled task count, then canonical subset order. No hidden fallback.
 feasible.sort((a,b)=>b.value-a.value||a.cost-b.cost||a.tasks-b.tasks||a.mask-b.mask);
 const clean=({mask,...v})=>v,alternatives=feasible.slice(0,3).map(clean),best=alternatives[0]??null;
 const deferred=ordered.filter(c=>!best?.selected.includes(c.id)).map(c=>{
  const containing=feasible.find(v=>v.selected.includes(c.id));
  return {id:c.id,reason:!best?'no_feasible_portfolio':containing?'lower_ranked_feasible_portfolio':'no_feasible_portfolio_includes_candidate',bestContaining:containing?clean(containing):null};
 });
 return {state:!best?'infeasible':best.selected.length?'selected':'empty_selection',candidateSubsets:2**ordered.length,feasibleCount:feasible.length,rejections,alternatives,best,deferred};
}
function compile(memoryStore,owner,input){
 if(!exact(input,['eventId','objective','candidates','policy','conflicts','consent'])||!label(input.eventId)||input.consent!==CONTEXT_CONSENT||
 typeof input.objective!=='string'||!input.objective.trim()||!input.objective.isWellFormed()||input.objective.includes('\0')||Buffer.byteLength(input.objective)>2000||
 !Array.isArray(input.candidates)||input.candidates.length<1||input.candidates.length>4||!Array.isArray(input.conflicts))deny('SPECIALIST_REQUEST');
 validatePolicy(input.policy);
 const planner=createKnowledgePlanner({mode:'offline-review',memoryStore,scope:owner,clock:()=>0,maxReviews:4});
 let candidates;
 try{candidates=input.candidates.map(c=>{
  if(!exact(c,['id','goal','refs','query','cost','value','required','dependsOn'])||!label(c.id)||!Array.isArray(c.dependsOn)||c.dependsOn.length>3)deny('SPECIALIST_CANDIDATE');
  const specialist=catalog.find(s=>s.goals.includes(c.goal));if(!specialist)deny('SPECIALIST_GOAL');
  const knowledge=planner.prepare({eventId:c.id,goal:c.goal,refs:c.refs,query:c.query,consent:input.consent}).manifest;
  if(!knowledge.mission.tasks.every(t=>specialist.tools.includes(t.tool)))deny('SPECIALIST_TOOL');
  return {id:c.id,cost:c.cost,value:c.value,required:c.required,dependsOn:c.dependsOn,specialist:specialist.id,taskCount:knowledge.mission.tasks.length,knowledge};
 });}finally{planner.close();}
 const decision=decide(candidates,input.policy,input.conflicts);
 const selected=new Set(decision.best?.selected??[]);
 const request={eventId:input.eventId,objective:input.objective,objectives:input.candidates.filter(c=>selected.has(c.id)).map(({id,goal,refs,query,dependsOn})=>({id,goal,refs,query,dependsOn})),consent:input.consent};
 let mission=null;
 if(decision.state==='selected'){
  const child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope:owner,clock:()=>0});
  try{mission=child.prepare(request).manifest;}finally{child.close();}
 }
 const manifest={schema:'eternyx-specialist-portfolio-v1',scope:owner,eventId:input.eventId,objective:input.objective,policy:input.policy,conflicts:input.conflicts,candidates,decision,mission};
 if(Buffer.byteLength(JSON.stringify(manifest))>131072)deny('SPECIALIST_MANIFEST_LIMIT');
 return {manifest,request};
}
function verifyManifest(m){
 if(!exact(m,['schema','scope','eventId','objective','policy','conflicts','candidates','decision','mission'])||m.schema!=='eternyx-specialist-portfolio-v1'||!same(decide(m.candidates,m.policy,m.conflicts),m.decision))return false;
 for(const c of m.candidates){
  const s=catalog.find(x=>x.id===c.specialist);
  if(!s||!same(c.knowledge.scope,m.scope)||c.knowledge.eventId!==c.id||!s.goals.includes(c.knowledge.goal)||c.taskCount!==c.knowledge.mission.tasks.length||!c.knowledge.mission.tasks.every(t=>s.tools.includes(t.tool)))return false;
 }
 if(m.decision.state!=='selected')return m.mission===null;
 const selected=new Set(m.decision.best.selected),chosen=m.candidates.filter(c=>selected.has(c.id)),by=new Map(chosen.map(c=>[c.id,c]));
 const plans=chosen.map(c=>({id:c.id,dependsOn:c.dependsOn,manifest:c.knowledge}));
 const tasks=chosen.flatMap(c=>c.knowledge.mission.tasks.map(t=>({id:c.id+'--'+t.id,tool:t.tool,input:t.input,dependsOn:c.dependsOn.flatMap(id=>by.get(id).knowledge.mission.tasks.map(d=>id+'--'+d.id))})));
 return same(m.mission,{schema:'eternyx-knowledge-mission-v1',scope:m.scope,eventId:m.eventId,objective:m.objective,plans,graph:{objective:m.objective,tasks},limits:{maxParallel:2,taskTimeoutMs:5000}});
}
function resultFor(m,missionResult){
 const body={schema:'eternyx-specialist-portfolio-result-v1',reviewHash:hash(m),allocation:m.decision.best,missionResult,modelUsed:false,externalActions:false,actualResourceUsageMeasured:false};
 return {...body,resultHash:hash(body)};
}
export function verifySpecialistPortfolioResult(m,r){
 try{return verifyManifest(m)&&m.decision.state==='selected'&&verifyKnowledgeMissionResult(m.mission,r.missionResult)&&same(resultFor(m,r.missionResult),r);}catch{return false;}
}
export function createSpecialistPortfolio({mode='locked',memoryStore,scope,clock=Date.now}={}){
 if(mode!=='offline-review')deny('SPECIALIST_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(v=>label(v,64))||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('SPECIALIST_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},reviews=new Map();let last=-1,active=null,closed=false;
 function now(){if(closed)deny('SPECIALIST_CLOSED');const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-TTL)||t<last)deny('INVALID_CLOCK');last=t;return t;}
 const view=e=>structuredClone(e.record);
 function get(id){const t=now(),e=reviews.get(id);if(!e)deny('SPECIALIST_UNKNOWN');if(e.record.state==='awaiting_review'&&t>=e.record.expiresAt)e.record.state='expired';return e;}
 function prepare(input){
  const t=now(),start=performance.now(),copy=structuredClone(input),{manifest,request}=compile(memoryStore,owner,copy);
  if(!verifyManifest(manifest))deny('SPECIALIST_PLAN_INTEGRITY');
  const reviewHash=hash(manifest);
  if(reviews.has(copy.eventId)){const e=get(copy.eventId);if(e.record.reviewHash!==reviewHash)deny('SPECIALIST_EVENT_CONFLICT');return view(e);}
  if(reviews.size>=8)deny('SPECIALIST_CAPACITY');
  const e={input:copy,request,child:null,record:{manifest,reviewHash,state:manifest.decision.state==='selected'?'awaiting_review':'not_executable',expiresAt:t+TTL,result:null,error:null,metrics:{planningMs:Math.max(0,performance.now()-start),executionMs:null}}};
  reviews.set(copy.eventId,e);return view(e);
 }
 function fresh(e){try{return same(compile(memoryStore,owner,e.input).manifest,e.record.manifest);}catch{return false;}}
 async function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('SPECIALIST_APPROVAL');
  const e=get(req.eventId),r=e.record;
  if(r.state!=='awaiting_review')deny('SPECIALIST_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('SPECIALIST_APPROVAL');
  if(active)deny('SPECIALIST_BUSY');
  if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';return view(e);}
  if(now()>=r.expiresAt){r.state='expired';return view(e);}
  active=e;r.state='running';const start=performance.now();
  try{
   e.child=createKnowledgeMissionController({mode:'offline-review',memoryStore,scope:owner,clock:now});
   const p=e.child.prepare(e.request);
   if(!same(p.manifest,r.manifest.mission))deny('SPECIALIST_CHANGED_MISSION');
   if(now()>=r.expiresAt){r.state='expired';}
   else{
    const d=await e.child.execute({eventId:e.request.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
    if(r.state!=='cancelled'){
     if(d.state!=='completed'){r.state=d.state==='invalidated'?'invalidated':'failed';r.error=d.error??'SPECIALIST_CHILD_FAILED';}
     else if(now()>=r.expiresAt)r.state='expired';
     else if(!fresh(e)){r.state='invalidated';r.error='KNOWLEDGE_STALE';}
     else{const result=resultFor(r.manifest,d.result);if(!verifySpecialistPortfolioResult(r.manifest,result))deny('SPECIALIST_RESULT');r.result=result;r.state='completed';}
    }
   }
  }catch{if(r.state!=='cancelled'){r.state='failed';r.error='SPECIALIST_EXECUTION_FAILED';}}
  finally{try{e.child?.close();}finally{e.child=null;active=null;r.metrics.executionMs=Math.max(0,performance.now()-start);}}
  return view(e);
 }
 function cancel(id){const e=get(id),r=e.record;if(!['awaiting_review','running'].includes(r.state))deny('SPECIALIST_INACTIVE');if(r.state==='running')e.child.cancel(e.request.eventId);r.state='cancelled';return view(e);}
 function close(){if(active)deny('SPECIALIST_BUSY');if(closed)return;for(const e of reviews.values())if(e.record.state==='awaiting_review')e.record.state='cancelled';closed=true;}
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),close});
}
