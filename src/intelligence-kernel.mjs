import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateMission,executeMission} from './core.mjs';
import {createSecurityAssessment,verifySecurityReport} from './security-assessment.mjs';
import {createEnterpriseReview,verifyEnterpriseReport} from './enterprise-review.mjs';
import {createCommerceReview,verifyCommerceReport} from './commerce-review.mjs';
import {createDiscovery} from './discovery.mjs';
import {inspectMedia} from './media-inspection.mjs';
import {validateDecisionProblem,solveDecision,verifyDecisionReport} from './cognitive-decision.mjs';
import {createCollectiveReview,verifyCollectiveReport} from './collective-review.mjs';
import {createOperationalWorkflow,verifyOperationalWorkflow} from './operational-workflow.mjs';
import {createUniverseBridge} from './universe-bridge.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const catalog=[
 {id:'compute.mission',engine:'Execution',mode:'local-reviewed'},
 {id:'cyber.assess',engine:'Cyber',mode:'local-reviewed'},
 {id:'enterprise.analyze',engine:'Enterprise',mode:'local-reviewed'},
 {id:'commerce.reconcile',engine:'Finance',mode:'local-reviewed'},
 {id:'discovery.search',engine:'Discovery',mode:'local-reviewed'},
 {id:'perception.inspect',engine:'Perception',mode:'local-reviewed'},
 {id:'cognitive.optimize',engine:'Cognitive',mode:'local-reviewed'},
 {id:'collective.review',engine:'Collective',mode:'locked'},
 {id:'workflow.prioritize',engine:'Executive',mode:'locked'},
 {id:'connect.universe-status',engine:'Connect',mode:'locked'},
 ...['connect.remote','compute.remote','automation.scheduler','engineering.execute','perception.semantic','evolution.promote'].map(id=>({id,engine:id.split('.')[0],mode:'locked'}))
];
const known=new Map(catalog.map(c=>[c.id,c.mode]));
export function capabilityCatalog(){return structuredClone(catalog);}
function localOperation(id,input,scope,clock,bridge,collectiveAssetId){
 switch(id){
  case 'compute.mission':validateMission(input);return ()=>executeMission(input);
  case 'cyber.assess':{
   const s=createSecurityAssessment({mode:'offline-review',snapshot:input,clock});
   return ()=>{const r=s.assess('APPROVE '+s.review().reviewHash);if(!verifySecurityReport(input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  }
  case 'enterprise.analyze':{
   if(input?.businessId!==scope.businessId)deny('CAPABILITY_SCOPE_DENIED');
   const s=createEnterpriseReview({mode:'offline-review',snapshot:input,clock});
   return ()=>{const r=s.analyze('APPROVE '+s.review().reviewHash);if(!verifyEnterpriseReport(input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  }
  case 'commerce.reconcile':{
   const s=createCommerceReview({mode:'offline-review',sellerId:scope.sellerId,snapshot:input,clock});
   return ()=>{const r=s.reconcile('APPROVE '+s.review().reviewHash);if(!verifyCommerceReport(input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  }
  case 'discovery.search':{
   if(!exact(input,['sources','query','sourceIds']))deny('INVALID_DISCOVERY_INPUT');
   const d=createDiscovery({mode:'offline-research',sources:input.sources});
   // Validate at dispatch; no inference or external I/O.
   return ()=>d.search({query:input.query,sourceIds:input.sourceIds});
  }
  case 'perception.inspect':return ()=>inspectMedia(input);
  case 'cognitive.optimize':validateDecisionProblem(input);return ()=>{const r=solveDecision(input);if(!verifyDecisionReport(input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  case 'collective.review':{
   if(collectiveAssetId===null)deny('CAPABILITY_LOCKED');
   const collectiveScope={businessId:scope.businessId,sellerId:scope.sellerId,assetId:collectiveAssetId};
   const s=createCollectiveReview({mode:'offline-review',scope:collectiveScope,input,clock});
   return ()=>{const r=s.analyze('APPROVE '+s.review().reviewHash);if(!verifyCollectiveReport(collectiveScope,input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  }
  case 'workflow.prioritize':{
   if(collectiveAssetId===null)deny('CAPABILITY_LOCKED');
   const workflowScope={businessId:scope.businessId,sellerId:scope.sellerId,assetId:collectiveAssetId};
   const w=createOperationalWorkflow({mode:'offline-review',scope:workflowScope,input,clock});
   return ()=>{const r=w.analyze('APPROVE '+w.review().reviewHash);if(!verifyOperationalWorkflow(workflowScope,input,r))deny('RESULT_VERIFICATION_FAILED');return r;};
  }
  case 'connect.universe-status':if(!bridge)deny('CAPABILITY_LOCKED');return ()=>bridge.accept(input);
  default:deny('CAPABILITY_LOCKED');
 }
}
// A trusted local single-operator control plane, not authenticated remote access.
export function createIntelligenceKernel({mode='locked',scope,clock=Date.now,maxRuns=16,universePublicKey=null,collectiveAssetId=null}={}){
 if(mode!=='local-rehearsal')deny('KERNEL_LOCKED');
 if(collectiveAssetId!==null&&!label(collectiveAssetId))deny('INVALID_COLLECTIVE_ASSET');
 if(!exact(scope,['actor','tenant','businessId','sellerId'])||!Object.values(scope).every(label)||typeof clock!=='function'||!Number.isSafeInteger(maxRuns)||maxRuns<1||maxRuns>32)deny('INVALID_KERNEL_CONFIG');
 const owner=structuredClone(scope),runs=new Map(),events=new Map();let last=-1;
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0||t>Number.MAX_SAFE_INTEGER-300000||t<last)deny('INVALID_CLOCK');last=t;return t;};
 const bridge=universePublicKey===null?null:createUniverseBridge({mode:'offline-rehearsal',owner:owner.actor,tenant:owner.tenant,publicKey:universePublicKey,clock:now});
 const catalogView=()=>capabilityCatalog().map(c=>((c.id==='connect.universe-status'&&bridge)||(['collective.review','workflow.prioritize'].includes(c.id)&&collectiveAssetId!==null))?{...c,mode:'local-reviewed'}:c);
 const view=r=>structuredClone(r.record);
 function refresh(r){if(r.record.state==='awaiting_review'&&now()>=r.record.expiresAt){r.record.state='expired';r.operation=null;}}
 function get(id){const r=runs.get(id);if(!r)deny('KERNEL_RUN_DENIED');refresh(r);return r;}
 function prepare(request){
  if(!exact(request,['eventId','capability','input'])||!label(request.eventId)||typeof request.capability!=='string')deny('INVALID_KERNEL_REQUEST');
  if(known.get(request.capability)!=='local-reviewed'&&!(bridge&&request.capability==='connect.universe-status')&&!(collectiveAssetId!==null&&['collective.review','workflow.prioritize'].includes(request.capability)))deny('CAPABILITY_LOCKED');
  // JSON-only trusted caller boundary; no callbacks or runtime objects.
  const input=structuredClone(request.input);
  let encoded;try{encoded=JSON.stringify(input);}catch{deny('INVALID_KERNEL_INPUT');}
  if(typeof encoded!=='string'||Buffer.byteLength(encoded)>1500000)deny('KERNEL_INPUT_LIMIT');
  const copy=JSON.parse(encoded);
  // Reject lossy JSON round trips (undefined, sparse arrays, non-finite values, etc.).
  if(!isDeepStrictEqual(input,copy))deny('INVALID_KERNEL_INPUT');
  const manifest={schema:'eternyx-kernel-review-v1',scope:owner,eventId:request.eventId,capability:request.capability,input:copy};
  const digest=hash(manifest);
  if(events.has(request.eventId)){
   const r=get(events.get(request.eventId));if(r.record.reviewHash!==digest)deny('KERNEL_EVENT_CONFLICT');return view(r);
  }
  if(runs.size>=maxRuns)deny('KERNEL_CAPACITY');
  const createdAt=now(),operation=localOperation(request.capability,copy,owner,now,bridge,collectiveAssetId);
  const record={id:randomUUID(),state:'awaiting_review',manifest,reviewHash:digest,createdAt,expiresAt:createdAt+300000,result:null,error:null};
  const r={record,operation};runs.set(record.id,r);events.set(request.eventId,record.id);return view(r);
 }
 function execute(req){
  if(!exact(req,['id','reviewHash','confirmation']))deny('INVALID_KERNEL_APPROVAL');
  const r=get(req.id),v=r.record;
  if(v.state!=='awaiting_review')deny('KERNEL_RUN_INACTIVE');
  if(req.reviewHash!==v.reviewHash||req.confirmation!=='APPROVE '+v.reviewHash||hash(v.manifest)!==v.reviewHash)deny('KERNEL_APPROVAL_REQUIRED');
  const op=r.operation;r.operation=null;v.state='running';
  try{
   const output=op(),body={schema:'eternyx-kernel-result-v1',reviewHash:v.reviewHash,capability:v.manifest.capability,output,externalActions:false};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch{v.state='failed';v.error='LOCAL_CAPABILITY_FAILED';}
  return view(r);
 }
 function cancel(id){const r=get(id);if(r.record.state!=='awaiting_review')deny('KERNEL_RUN_INACTIVE');r.operation=null;r.record.state='cancelled';return view(r);}
 return Object.freeze({catalog:catalogView,prepare,execute,cancel,inspect:id=>view(get(id)),status:()=>[...runs.values()].map(r=>{refresh(r);return view(r);})});
}
