import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createEngineeringWorkspace,ENGINEERING_CONSENT} from './engineering-workspace.mjs';
import {inspectProjectSource,createProjectReleaseEngine,verifyProjectReleasePackage} from './project-release-engine.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const text=(v,max)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&v.trim().length>0&&Buffer.byteLength(v)<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const copy=v=>structuredClone(v);
const invalid=()=>deny('INVALID_ENGINEERING_PIPELINE');
const terminal=new Set(['completed','blocked','failed','cancelled','expired']);
export function compileEngineeringPipeline(request){
 if(!exact(request,['eventId','projectId','revision','objective','files','stages'])||!id(request.eventId)||!id(request.projectId)||!int(request.revision,1,999999)||!text(request.objective,1000)||!Array.isArray(request.stages)||!int(request.stages.length,1,3))invalid();
 const baseline=inspectProjectSource(request.files),known=new Set(baseline.files.map(f=>f.path)),ids=new Set(),paths=new Set(),assertionIds=new Set(),stages=[];
 for(const s of request.stages){
  if(!exact(s,['id','objective','paths','dependsOn','assertions'])||!id(s.id)||ids.has(s.id)||!text(s.objective,1000)||!Array.isArray(s.paths)||!int(s.paths.length,1,3)||new Set(s.paths).size!==s.paths.length||!s.paths.every(p=>known.has(p))||!Array.isArray(s.dependsOn)||s.dependsOn.length>2||new Set(s.dependsOn).size!==s.dependsOn.length||!s.dependsOn.every(id)||s.dependsOn.includes(s.id))invalid();
  const assertions=inspectProjectSource(baseline.files,s.assertions).assertions;
  for(const a of assertions){if(assertionIds.has(a.id))invalid();assertionIds.add(a.id);}
  if(!assertions.length)deny('PIPELINE_ASSERTIONS_REQUIRED');
  ids.add(s.id);s.paths.forEach(p=>paths.add(p));
  stages.push({id:s.id,objective:s.objective,paths:[...s.paths],dependsOn:[...s.dependsOn],assertions});
 }
 if(paths.size>3||assertionIds.size>12||stages.some(s=>s.dependsOn.some(d=>!ids.has(d))))invalid();
 // Stable topological ordering of explicitly declared prerequisites.
 const ordered=[],done=new Set();
 while(ordered.length<stages.length){
  const next=stages.find(s=>!done.has(s.id)&&s.dependsOn.every(d=>done.has(d)));
  if(!next)deny('PIPELINE_DEPENDENCY_CYCLE');
  ordered.push(next);done.add(next.id);
 }
 return {eventId:request.eventId,projectId:request.projectId,revision:request.revision,objective:request.objective,baseline:baseline.files,inventory:baseline.inventory,stages:ordered};
}
function diagnosis(result){
 return {kind:'validation_blocked',syntax:result.evidence.checks.filter(c=>!c.after).map(c=>c.path),assertions:result.regression.filter(c=>!c.after).map(c=>c.id),unresolved:result.addedUnresolved.map(c=>c.from),integrity:result.evidence.unchanged&&result.evidence.changed};
}
export function createEngineeringPipeline({mode='locked',scope,adapter,clock=Date.now,maxRuns=4}={}){
 if(mode!=='local-rehearsal')deny('PIPELINE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||!adapter||typeof adapter.generate!=='function'||typeof clock!=='function'||!int(maxRuns,1,8))invalid();
 const owner=copy(scope),runs=new Map(),events=new Map();let last=-1,busy=false;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('PIPELINE_CLOCK_INVALID');last=t;return t;};
 const guard=ctx=>{if(!same(ctx,owner))deny('PIPELINE_SCOPE_DENIED');};
 const view=r=>copy(r.record);
 function get(ctx,id){
  guard(ctx);const r=runs.get(id);if(!r)deny('PIPELINE_RUN_DENIED');
  const v=r.record;if(v.review&&!terminal.has(v.state)&&now()>=v.review.expiresAt){v.state='expired';v.review=null;r.pending=null;}
  return r;
 }
 function issue(r,state,kind,payload){
  const v=r.record,t=now(),manifest={schema:'eternyx-engineering-pipeline-step-v1',runId:v.id,planHash:v.planHash,kind,stageIndex:v.stageIndex,attempt:v.attempt,payload,expiresAt:t+300000};
  v.state=state;v.review={manifest,reviewHash:hash(manifest),expiresAt:manifest.expiresAt};
 }
 function approve(ctx,approval,state,verb){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('PIPELINE_APPROVAL_REQUIRED');
  const r=get(ctx,approval.id),v=r.record,q=v.review;
  if(v.state!==state||!q)deny('PIPELINE_RUN_INACTIVE');
  if(approval.reviewHash!==q.reviewHash||approval.confirmation!==verb+' '+q.reviewHash||hash(q.manifest)!==q.reviewHash)deny('PIPELINE_APPROVAL_REQUIRED');
  return r;
 }
 function prepare(ctx,request){
  guard(ctx);const plan=compileEngineeringPipeline(request),planHash=hash({scope:owner,plan});
  if(events.has(plan.eventId)){const r=get(ctx,events.get(plan.eventId));if(r.record.planHash!==planHash)deny('PIPELINE_EVENT_CONFLICT');return view(r);}
  if(runs.size>=maxRuns)deny('PIPELINE_CAPACITY');
  const record={id:randomUUID(),scope:copy(owner),plan,planHash,state:'awaiting_plan',stageIndex:0,attempt:1,current:copy(plan.baseline),history:[],review:null,result:null,error:null};
  const r={record,pending:null,package:null,diagnostic:null};
  issue(r,'awaiting_plan','start',{planHash,stages:plan.stages.map(s=>({id:s.id,dependsOn:s.dependsOn,paths:s.paths}))});
  runs.set(record.id,r);events.set(plan.eventId,record.id);return view(r);
 }
 function inferenceReview(r){
  const v=r.record,s=v.plan.stages[v.stageIndex];
  const objective=s.objective+(r.diagnostic?'\nPrior attempt did not pass. Correct the reviewed objective. Diagnostic: '+JSON.stringify(r.diagnostic).slice(0,650):'');
  issue(r,'awaiting_inference','infer',{stageId:s.id,objective,selected:v.current.filter(f=>s.paths.includes(f.path)).map(f=>({path:f.path,hash:hash(f.content)})),diagnostic:r.diagnostic});
 }
 function start(ctx,approval){
  const r=approve(ctx,approval,'awaiting_plan','START');inferenceReview(r);return view(r);
 }
 function retryOrBlock(r,reason,evidence=null){
  const v=r.record,s=v.plan.stages[v.stageIndex];
  v.history.push({stageId:s.id,attempt:v.attempt,state:'blocked',diagnosis:reason,evidence});
  r.pending=null;v.review=null;r.diagnostic=reason;
  if(v.attempt===1){v.attempt=2;inferenceReview(r);}
  else{v.state='blocked';v.error='PIPELINE_STAGE_BLOCKED';}
 }
 function assertionsThrough(v){return v.plan.stages.slice(0,v.stageIndex+1).flatMap(s=>s.assertions);}
 function engineFor(v,changes,assertions,final=false){
  const engine=createProjectReleaseEngine({mode:'local-rehearsal',scope:owner,clock,maxRuns:1});
  const eventId=final?v.plan.eventId:hash({eventId:v.plan.eventId,stage:v.stageIndex,attempt:v.attempt}).slice(0,48);
  const review=engine.prepare(owner,{eventId,projectId:v.plan.projectId,revision:v.plan.revision,objective:final?v.plan.objective:v.plan.stages[v.stageIndex].objective,files:final?v.plan.baseline:v.current,changes,assertions});
  return {engine,review};
 }
 async function propose(ctx,approval){
  const r=approve(ctx,approval,'awaiting_inference','INFER'),v=r.record,s=v.plan.stages[v.stageIndex];
  if(busy)deny('PIPELINE_BUSY');
  const objective=v.review.manifest.payload.objective;
  busy=true;v.review=null;v.state='inferencing';
  try{
   const workspace=createEngineeringWorkspace({mode:'local-rehearsal',adapter,files:v.current,clock});
   const p=await workspace.propose({objective,paths:s.paths,consent:ENGINEERING_CONSENT});
   if(v.state==='cancelled')return view(r);
   if(p.state!=='awaiting_review'){retryOrBlock(r,{kind:'no_changes'});return view(r);}
   const changes=p.review.manifest.changes.map(c=>({path:c.path,content:c.after}));
   const pending=engineFor(v,changes,assertionsThrough(v));
   r.pending={...pending,proposalHash:p.review.reviewHash};
   issue(r,'awaiting_validation','validate',{stageId:s.id,proposalHash:r.pending.proposalHash,releaseReview:pending.review});
   return view(r);
  }catch{
   if(v.state!=='cancelled')retryOrBlock(r,{kind:'proposal_rejected'});
   return view(r);
  }finally{busy=false;}
 }
 const accept=p=>p.engine.execute(owner,{id:p.review.id,reviewHash:p.review.reviewHash,confirmation:'APPROVE '+p.review.reviewHash});
 function prepareFinal(r){
  const v=r.record;
  const changes=v.current.filter(f=>v.plan.baseline.find(b=>b.path===f.path).content!==f.content);
  if(!changes.length){v.state='blocked';v.error='PIPELINE_NO_NET_CHANGE';v.review=null;return;}
  r.pending=engineFor(v,changes,v.plan.stages.flatMap(s=>s.assertions),true);
  issue(r,'awaiting_final','finalize',{releaseReview:r.pending.review,stageEvidenceHashes:v.history.filter(h=>h.state==='passed').map(h=>h.evidence.resultHash)});
 }
 function validate(ctx,approval){
  const r=approve(ctx,approval,'awaiting_validation','VALIDATE'),v=r.record,p=r.pending,s=v.plan.stages[v.stageIndex];
  v.review=null;r.pending=null;v.state='validating';
  let done;
  try{done=accept(p);}
  catch{retryOrBlock(r,{kind:'validation_unavailable'});return view(r);}
  if(done.state!=='completed'||!p.engine.verify(owner,done.id,done.result)){retryOrBlock(r,{kind:'validation_unavailable'});return view(r);}
  if(done.result.release.releaseGate!=='passed'){retryOrBlock(r,diagnosis(done.result),done.result);return view(r);}
  v.current=copy(p.review.manifest.plan.after);
  v.history.push({stageId:s.id,attempt:v.attempt,state:'passed',proposalHash:p.proposalHash,evidence:done.result});
  v.stageIndex++;v.attempt=1;r.diagnostic=null;
  try{if(v.stageIndex===v.plan.stages.length)prepareFinal(r);else inferenceReview(r);}
  catch{r.pending=null;v.review=null;v.state='failed';v.error='PIPELINE_PREPARATION_FAILED';}
  return view(r);
 }
 function finalize(ctx,approval){
  const r=approve(ctx,approval,'awaiting_final','FINALIZE'),v=r.record,p=r.pending;
  v.review=null;r.pending=null;v.state='validating';
  try{
   const done=accept(p);
   if(done.state!=='completed'||!p.engine.verify(owner,done.id,done.result))deny('PIPELINE_FINAL_VALIDATION_FAILED');
   if(done.result.release.releaseGate!=='passed'){v.state='blocked';v.error='PIPELINE_FINAL_BLOCKED';return view(r);}
   const pkg=p.engine.exportRelease(owner,{id:done.id,reviewHash:done.reviewHash,confirmation:'EXPORT '+done.reviewHash});
   verifyProjectReleasePackage(pkg);r.package=pkg;
   const body={schema:'eternyx-engineering-pipeline-receipt-v1',planHash:v.planHash,projectId:v.plan.projectId,revision:v.plan.revision,targetRevision:v.plan.revision+1,stages:v.history.map(h=>({stageId:h.stageId,attempt:h.attempt,state:h.state,evidenceHash:h.evidence?.resultHash??null,diagnosisHash:h.diagnosis?hash(h.diagnosis):null})),finalReceiptHash:pkg.receipt.resultHash,packageHash:pkg.packageHash,projectCodeExecuted:false,repositoryWritten:false,published:false};
   v.result={...body,resultHash:hash(body)};v.state='completed';
  }catch{r.package=null;v.state='failed';v.error='PIPELINE_FINAL_VALIDATION_FAILED';}
  return view(r);
 }
 function cancel(ctx,id){
  const r=get(ctx,id),v=r.record;if(terminal.has(v.state))deny('PIPELINE_RUN_INACTIVE');
  v.state='cancelled';v.review=null;r.pending=null;return view(r);
 }
 function verify(ctx,id,receipt){
  const r=get(ctx,id),v=r.record;if(v.state!=='completed'||!same(receipt,v.result)||!r.package)return false;
  const {resultHash,...body}=receipt;
  return resultHash===hash(body)&&body.planHash===v.planHash&&body.packageHash===r.package.packageHash&&verifyProjectReleasePackage(r.package).resultHash===body.finalReceiptHash;
 }
 function exportRelease(ctx,request){
  if(!exact(request,['id','resultHash','confirmation']))deny('PIPELINE_APPROVAL_REQUIRED');
  const r=get(ctx,request.id),v=r.record;
  if(v.state!=='completed'||!verify(ctx,v.id,v.result))deny('PIPELINE_RUN_INACTIVE');
  if(request.resultHash!==v.result.resultHash||request.confirmation!=='EXPORT '+v.result.resultHash)deny('PIPELINE_APPROVAL_REQUIRED');
  return copy({receipt:v.result,package:r.package});
 }
 function history(ctx){
  guard(ctx);
  return [...runs.keys()].reverse().map(id=>{
   const v=get(ctx,id).record;
   return {id,projectId:v.plan.projectId,revision:v.plan.revision,state:v.state,stageIndex:v.stageIndex,stages:v.plan.stages.length,attempt:v.attempt,planHash:v.planHash,resultHash:v.result?.resultHash??null};
  });
 }
 return Object.freeze({prepare,start,propose,validate,finalize,cancel,verify,exportRelease,history,inspect:(ctx,id)=>view(get(ctx,id))});
}
