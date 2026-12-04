import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';
import {synthesizeKnowledge} from './knowledge-synthesis.mjs';
import {analyzeCausalModel} from './causal-reasoning.mjs';
import {normalizeCounterfactualProblem,analyzeCounterfactuals} from './counterfactual-intelligence.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const tripleKey=q=>JSON.stringify([q.subject,q.predicate,q.object]);
const same=isDeepStrictEqual;
function normalize(input){
 let p;try{p=structuredClone(input);const raw=JSON.stringify(p);if(typeof raw!=='string'||Buffer.byteLength(raw)>65536||!same(p,JSON.parse(raw)))deny('COGNITIVE_INVALID_DATA');}catch{deny('COGNITIVE_INVALID_DATA');}
 if(!exact(p,['strategy','gates'])||!Array.isArray(p.gates)||p.gates.length<1||p.gates.length>4)deny('COGNITIVE_INVALID_PROBLEM');
 const strategy=normalizeCounterfactualProblem(p.strategy),ids=new Set(strategy.baseline.options.map(o=>o.id));
 if(ids.size!==p.gates.length)deny('COGNITIVE_GATE_COVERAGE');
 const seen=new Set(),gates=[];
 for(const g of p.gates){
  if(!exact(g,['optionId','claim','causalModel','minimumEffectBps'])||!ids.has(g.optionId)||seen.has(g.optionId)||!exact(g.claim,['subject','predicate','object'])||!Number.isSafeInteger(g.minimumEffectBps)||g.minimumEffectBps<1||g.minimumEffectBps>10000)deny('COGNITIVE_INVALID_GATE');
  seen.add(g.optionId);gates.push({optionId:g.optionId,claim:{subject:g.claim.subject,predicate:g.claim.predicate,object:g.claim.object},causalModel:g.causalModel,minimumEffectBps:g.minimumEffectBps});
 }
 gates.sort((a,b)=>cmp(a.optionId,b.optionId));
 return {strategy,gates};
}
function compute(p,records){
 const queries=[...new Map(p.gates.map(g=>[tripleKey(g.claim),g.claim])).values()];
 const knowledge=synthesizeKnowledge(records,queries);
 const findings=new Map(knowledge.findings.map(f=>[tripleKey(f.claim),f]));
 const gates=p.gates.map(g=>{
  const f=findings.get(tripleKey(g.claim)),causal=analyzeCausalModel(g.causalModel),effect=causal.conditionalEffect;
  const reasons=[];
  if(f.state!=='support_only')reasons.push('knowledge_'+f.state);
  if(effect===null)reasons.push('causal_evidence_impossible');
  else if(BigInt(effect.numerator)*10000n<BigInt(effect.denominator)*BigInt(g.minimumEffectBps))reasons.push('causal_effect_below_threshold');
  return {optionId:g.optionId,claim:g.claim,evidenceState:f.state,minimumEffectBps:g.minimumEffectBps,causal,reasons};
 });
 const byId=new Map(gates.map(g=>[g.optionId,g])),options=p.strategy.baseline.options;
 // Block dependent options transitively without ever dropping a required
 // option silently. No inferred links between claims and causal parameters.
 let changed=true;
 while(changed){
  changed=false;
  for(const o of options){
   const g=byId.get(o.id);
   if(!g.reasons.length&&o.dependsOn.some(id=>byId.get(id).reasons.length)){
    g.reasons.push('blocked_prerequisite');changed=true;
   }
  }
 }
 const eligible=gates.filter(g=>!g.reasons.length).map(g=>g.optionId),allowed=new Set(eligible);
 const blockedRequired=options.filter(o=>o.required&&!allowed.has(o.id)).map(o=>o.id);
 let strategy=null,state;
 if(blockedRequired.length)state='hold_required_option_blocked';
 else if(!eligible.length)state='hold_no_eligible_options';
 else{
  const s=p.strategy;
  const filtered={baseline:{budget:s.baseline.budget,options:options.filter(o=>allowed.has(o.id)),conflicts:s.baseline.conflicts.filter(pair=>pair.every(id=>allowed.has(id)))},scenarios:s.scenarios.map(w=>({id:w.id,budget:w.budget,overrides:w.overrides.filter(o=>allowed.has(o.id))}))};
  strategy=analyzeCounterfactuals(filtered);
  state=!strategy.best?'hold_no_common_feasible_plan':!strategy.best.selected.length?'hold_empty_strategy':'candidate_for_manual_review';
 }
 return {schema:'eternyx-unified-cognitive-v1',problemHash:hash(p),state,knowledge,gates,eligibleOptions:eligible,blockedRequired,strategy,knowledgeAuthenticatesCausalModel:false,assumptionsOnly:true,executed:false,modelUsed:false,externalActions:false};
}
export function analyzeCognitiveStrategy(input,records){return compute(normalize(input),records);}
export function createCognitiveStrategyReview({mode='locked',scope,memoryStore,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COGNITIVE_STRATEGY_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||!memoryStore||typeof memoryStore.scope!=='function'||typeof clock!=='function')deny('COGNITIVE_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},memory=memoryStore.scope(owner),reviews=new Map();let last=-1;
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0||t<last||t>Number.MAX_SAFE_INTEGER-300000)deny('COGNITIVE_INVALID_CLOCK');last=t;return t;};
 const view=r=>structuredClone(r);
 function get(id){const r=reviews.get(id);if(!r)deny('COGNITIVE_UNKNOWN_REVIEW');const t=now();if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';return r;}
 function prepare(req){
  if(!exact(req,['eventId','refs','consent','problem'])||!label(req.eventId))deny('COGNITIVE_INVALID_REQUEST');
  const t=now(),problem=normalize(req.problem),records=JSON.parse(resolveSelectedMemory(memory,req.refs,req.consent)).sort((a,b)=>cmp(a.id,b.id));
  const preview=compute(problem,records);
  const refs=records.map(({id,revision})=>({id,revision}));
  const manifest={schema:'eternyx-unified-cognitive-review-v1',scope:owner,eventId:req.eventId,refs,problem,sources:preview.knowledge.sources,externalActions:false};
  const reviewHash=hash(manifest);
  if(reviews.has(req.eventId)){const r=get(req.eventId);if(r.reviewHash!==reviewHash)deny('COGNITIVE_EVENT_CONFLICT');return view(r);}
  if(reviews.size>=8)deny('COGNITIVE_REVIEW_CAPACITY');
  const r={manifest,reviewHash,state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};reviews.set(req.eventId,r);return view(r);
 }
 function reportFor(r){
  const records=JSON.parse(resolveSelectedMemory(memory,r.manifest.refs,CONTEXT_CONSENT)),report=compute(r.manifest.problem,records);
  if(!same(report.knowledge.sources,r.manifest.sources))deny('COGNITIVE_STALE');
  return report;
 }
 function execute(req){
  if(!exact(req,['eventId','reviewHash','confirmation']))deny('COGNITIVE_INVALID_APPROVAL');
  const r=get(req.eventId);if(r.state!=='awaiting_review')deny('COGNITIVE_INACTIVE');
  if(req.reviewHash!==r.reviewHash||req.confirmation!=='APPROVE '+r.reviewHash)deny('COGNITIVE_APPROVAL_REQUIRED');
  let report;try{report=reportFor(r);}catch{r.state='invalidated';deny('COGNITIVE_STALE_OR_INVALID');}
  if(now()>=r.expiresAt){r.state='expired';deny('COGNITIVE_INACTIVE');}
  const body={schema:'eternyx-unified-cognitive-receipt-v1',reviewHash:r.reviewHash,report};
  r.result={...body,resultHash:hash(body)};r.state='completed';return view(r);
 }
 function cancel(id){const r=get(id);if(r.state!=='awaiting_review')deny('COGNITIVE_INACTIVE');r.state='cancelled';return view(r);}
 function verifyReceipt(id,receipt){
  const r=get(id);if(r.state!=='completed')return false;
  try{const body={schema:'eternyx-unified-cognitive-receipt-v1',reviewHash:r.reviewHash,report:reportFor(r)};return same(receipt,{...body,resultHash:hash(body)});}catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),verifyReceipt});
}
