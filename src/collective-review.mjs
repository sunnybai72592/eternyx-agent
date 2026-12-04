import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createEnterpriseReview,verifyEnterpriseReport} from './enterprise-review.mjs';
import {createCommerceReview,verifyCommerceReport} from './commerce-review.mjs';
import {createSecurityAssessment,verifySecurityReport} from './security-assessment.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const schema='eternyx-collective-review-v1';
function boundedCopy(v){
 const clone=structuredClone(v),encoded=JSON.stringify(clone);
 if(typeof encoded!=='string'||Buffer.byteLength(encoded)>262144||!isDeepStrictEqual(clone,JSON.parse(encoded)))deny('COLLECTIVE_INPUT_LIMIT');
 return clone;
}
function prepare(scope,input){
 if(!exact(scope,['businessId','sellerId','assetId'])||!Object.values(scope).every(label)||!exact(input,['enterprise','commerce','security']))deny('INVALID_COLLECTIVE_INPUT');
 const s=boundedCopy(input);
 if(s.enterprise?.businessId!==scope.businessId||s.commerce?.sellerId!==scope.sellerId||s.security?.assetId!==scope.assetId)deny('COLLECTIVE_SCOPE_DENIED');
 // Domain review constructors validate and canonicalize inputs without running their analyses.
 const clock=()=>0;
 const enterprise=createEnterpriseReview({mode:'offline-review',snapshot:s.enterprise,clock});
 const commerce=createCommerceReview({mode:'offline-review',snapshot:s.commerce,sellerId:scope.sellerId,clock});
 const security=createSecurityAssessment({mode:'offline-review',snapshot:s.security,clock});
 const evidence={enterprise:enterprise.review().evidence,commerce:commerce.review().evidence,security:security.review().evidence};
 return {manifest:{schema,scope:structuredClone(scope),evidence},enterprise,commerce,security};
}
function evaluate(p){
 const {manifest,enterprise,commerce,security}=p;
 const e=enterprise.analyze('APPROVE '+enterprise.review().reviewHash);
 const c=commerce.reconcile('APPROVE '+commerce.review().reviewHash);
 const s=security.assess('APPROVE '+security.review().reviewHash);
 if(!verifyEnterpriseReport(manifest.evidence.enterprise,e)||!verifyCommerceReport(manifest.evidence.commerce,c)||!verifySecurityReport(manifest.evidence.security,s))deny('COLLECTIVE_VERIFICATION_FAILED');
 const tasks=[];
 function add(engine,action,priority,evidenceHash,references){
  if(references.length)tasks.push({id:engine+'-'+action,engine,action,priority,evidenceHash,references,status:'draft'});
 }
 // No inference of identity linkage, currency conversion or order correspondence
 // across independently supplied snapshots.
 add('Cyber','review_high_security_gaps',2,s.evidenceHash,s.checks.filter(x=>x.status==='gap'&&x.severity==='high').map(x=>({checkId:x.id})));
 add('Cyber','review_other_security_gaps',1,s.evidenceHash,s.checks.filter(x=>x.status==='gap'&&x.severity!=='high').map(x=>({checkId:x.id})));
 add('Cyber','collect_missing_security_evidence',1,s.evidenceHash,s.checks.filter(x=>x.status==='unknown').map(x=>({checkId:x.id})));
 for(const [kind,action,priority] of [
  ['unallocated_demand_shortfall','review_unallocated_orders',2],
  ['below_reorder_point','review_stock_plan',1],
  ['negative_gross_margin','review_product_costs',1]
 ])add('Enterprise',action,priority,e.evidenceHash,e.alerts.filter(x=>x.kind===kind).map(x=>({sku:x.sku,units:x.units})));
 for(const [kind,action,priority] of [
  ['payout_difference','review_payout_difference',2],
  ['unmatched_transaction','review_unmatched_transactions',1],
  ['unallocated_adjustment','review_unallocated_adjustments',1],
  ['missing_order_activity','review_missing_order_activity',1],
  ['order_net_difference','review_order_net_differences',1]
 ])add('Finance',action,priority,c.evidenceHash,c.exceptions.filter(x=>x.kind===kind).map(({kind,...x})=>x));
 if(c.conclusion==='insufficient_activity')add('Finance','collect_settlement_activity',1,c.evidenceHash,[{settlementId:c.settlementId}]);
 tasks.sort((a,b)=>b.priority-a.priority||(a.id<b.id?-1:a.id>b.id?1:0));
 const body={schema:'eternyx-collective-report-v1',reviewHash:hash(manifest),scope:manifest.scope,
  reports:{enterprise:e,commerce:c,security:s},drafts:tasks,draftCount:tasks.length,
  disposition:tasks.length?'manual_follow_up_required':'no_follow_up_in_supplied_checks',
  crossSourceLinkageVerified:false,sourceAuthenticityVerified:false,financialTotalsCombined:false,
  modelUsed:false,externalActions:false,productionReady:false};
 return {...body,resultHash:hash(body)};
}
// Trusted local operator; one-use exact review of all three snapshots.
// No calls to live accounts or automatic authorization of follow-ups.
export function createCollectiveReview({mode='locked',scope,input,clock=Date.now}={}){
 if(mode!=='offline-review')deny('COLLECTIVE_LOCKED');
 if(typeof clock!=='function')deny('INVALID_CLOCK');
 const p=prepare(scope,input),reviewHash=hash(p.manifest);
 let last=-1,state='awaiting_review';
 function now(){const t=clock();if(!Number.isSafeInteger(t)||t<0||t>Number.MAX_SAFE_INTEGER-300000||t<last)deny('INVALID_CLOCK');last=t;return t;}
 const expiresAt=now()+300000;
 function refresh(){if(state==='awaiting_review'&&now()>=expiresAt)state='expired';}
 function review(){refresh();return structuredClone({state,manifest:p.manifest,reviewHash,expiresAt});}
 function analyze(confirmation){
  refresh();if(state!=='awaiting_review')deny('COLLECTIVE_INACTIVE');
  if(confirmation!=='APPROVE '+reviewHash)deny('COLLECTIVE_APPROVAL_REQUIRED');
  state='running';
  try{const r=evaluate(p);state='completed';return structuredClone(r);}catch{state='failed';deny('COLLECTIVE_ANALYSIS_FAILED');}
 }
 function cancel(){refresh();if(state!=='awaiting_review')deny('COLLECTIVE_INACTIVE');state='cancelled';}
 return Object.freeze({review,analyze,cancel});
}
export function verifyCollectiveReport(scope,input,report){
 try{return isDeepStrictEqual(evaluate(prepare(scope,input)),report);}catch{return false;}
}
