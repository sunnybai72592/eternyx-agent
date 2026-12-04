import {createHash,randomUUID} from 'node:crypto';
import {verifyEnterpriseReport} from './enterprise-review.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const kinds=['unallocated_demand_shortfall','below_reorder_point','negative_gross_margin'];
const actions=Object.freeze({
 unallocated_demand_shortfall:'review_unallocated_orders',
 below_reorder_point:'review_stock_plan',
 negative_gross_margin:'review_product_costs'
});
const terminal=new Set(['completed','cancelled','expired']);
const schema='eternyx-business-automation-v1';
function normalizeRules(rules){
 if(!Array.isArray(rules)||rules.length<1||rules.length>3)deny('INVALID_AUTOMATION_RULES');
 const seen=new Set(),out=[];
 for(const r of rules){
  if(!exact(r,['kind','enabled'])||!kinds.includes(r.kind)||seen.has(r.kind)||typeof r.enabled!=='boolean')deny('INVALID_AUTOMATION_RULE');
  seen.add(r.kind);out.push({kind:r.kind,enabled:r.enabled});
 }
 return out.sort((a,b)=>kinds.indexOf(a.kind)-kinds.indexOf(b.kind));
}
// Trusted local controller, not a scheduler, authenticated API or external dispatcher.
export function createBusinessAutomation({mode='locked',businessId,clock=Date.now,maxRuns=16}={}){
 if(mode!=='offline-rehearsal')deny('BUSINESS_AUTOMATION_LOCKED');
 if(!label(businessId)||typeof clock!=='function'||!int(maxRuns,1,32))deny('INVALID_AUTOMATION_CONFIG');
 const runs=new Map(),events=new Map(),evidenceKeys=new Set();let lastTime=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<lastTime)deny('INVALID_CLOCK');lastTime=n;return n;};
 function expire(r,t){if(r.state==='awaiting_review'&&t>=r.expiresAt)r.state='expired';}
 function view(r){return structuredClone(r);}
 function get(id){const r=runs.get(id);if(!r)deny('AUTOMATION_RUN_NOT_FOUND');expire(r,now());return r;}
 function prepare(input){
  if(!exact(input,['eventId','snapshot','report','rules'])||!label(input.eventId))deny('INVALID_AUTOMATION_EVENT');
  const {eventId,snapshot,report}=structuredClone(input);
  const rules=normalizeRules(input.rules);
  if(snapshot?.businessId!==businessId||report?.businessId!==businessId)deny('BUSINESS_SCOPE_DENIED');
  if(!verifyEnterpriseReport(snapshot,report))deny('ENTERPRISE_EVIDENCE_DENIED');
  const evidenceKey=hash({businessId,evidenceHash:report.evidenceHash,rules});
  const fingerprint=hash({eventId,evidenceKey});
  const t=now();
  if(events.has(eventId)){
   const r=runs.get(events.get(eventId));
   if(r.fingerprint!==fingerprint)deny('AUTOMATION_EVENT_CONFLICT');
   expire(r,t);return view(r);
  }
  // A new event ID cannot bypass deduplication of identical evidence and policy.
  if(evidenceKeys.has(evidenceKey))deny('AUTOMATION_EVIDENCE_REPLAY');
  if(runs.size>=maxRuns)deny('AUTOMATION_CAPACITY');
  const enabled=new Set(rules.filter(r=>r.enabled).map(r=>r.kind));
  const drafts=report.alerts.filter(a=>enabled.has(a.kind)).map(a=>({
   id:hash({evidenceKey,sku:a.sku,kind:a.kind}),sku:a.sku,kind:a.kind,action:actions[a.kind],units:a.units,status:'draft'
  }));
  const manifest={schema,businessId,eventId,evidenceHash:report.evidenceHash,asOf:report.asOf,rules,drafts};
  const r={id:randomUUID(),state:'awaiting_review',fingerprint,manifest,reviewHash:hash(manifest),createdAt:t,expiresAt:t+300000,result:null};
  runs.set(r.id,r);events.set(eventId,r.id);evidenceKeys.add(evidenceKey);
  return view(r);
 }
 function execute(request){
  if(!exact(request,['id','reviewHash','confirmation']))deny('INVALID_AUTOMATION_APPROVAL');
  const r=get(request.id);
  if(r.state!=='awaiting_review')deny('AUTOMATION_RUN_INACTIVE');
  if(request.reviewHash!==r.reviewHash||request.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)deny('AUTOMATION_APPROVAL_REQUIRED');
  // The only action is materializing local draft follow-up records.
  r.state='completed';
  const result={schema:'eternyx-business-automation-result-v1',runId:r.id,reviewHash:r.reviewHash,evidenceHash:r.manifest.evidenceHash,drafts:structuredClone(r.manifest.drafts),draftCount:r.manifest.drafts.length,externalActions:false,schedulerEnabled:false,financialMutation:false};
  r.result={...result,resultHash:hash(result)};
  return view(r);
 }
 function cancel(id){const r=get(id);if(r.state!=='awaiting_review')deny('AUTOMATION_RUN_INACTIVE');r.state='cancelled';return view(r);}
 function status(){const t=now();return [...runs.values()].map(r=>{expire(r,t);return view(r);});}
 return Object.freeze({prepare,execute,cancel,inspect:id=>view(get(id)),status,capacity:()=>({retained:runs.size,maxRuns,terminal:[...runs.values()].filter(r=>terminal.has(r.state)).length})});
}
