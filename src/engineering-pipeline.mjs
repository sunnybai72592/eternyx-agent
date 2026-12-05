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
export function createEngineeringPipeline({mode='locked',scope,adapter,clock=Date.now,maxRuns=4,journal=null}={}){
 if(mode!=='local-rehearsal')deny('PIPELINE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||!adapter||typeof adapter.generate!=='function'||typeof clock!=='function'||!int(maxRuns,1,8))invalid();
 const owner=copy(scope),runs=new Map(),events=new Map();let last=-1,busy=false,faulted=false;
 const now=()=>{const t=clock();if(!int(t,0,Number.MAX_SAFE_INTEGER-300000)||t<last)deny('PIPELINE_CLOCK_INVALID');last=t;return t;};
 const guard=ctx=>{if(!same(ctx,owner))deny('PIPELINE_SCOPE_DENIED');if(faulted)deny('PIPELINE_JOURNAL_FAULT');};
 const view=r=>copy(r.record);
 function persist(r,action,approvalHash=null){
  if(!journal)return;
  if(faulted)deny('PIPELINE_JOURNAL_FAULT');
  try{
   r.head=journal.append(owner,{runId:r.record.id,eventId:r.record.plan.eventId,expectedHead:r.head??null,action,approvalHash,snapshot:{record:r.record,package:r.package,diagnostic:r.diagnostic,recovery:r.recovery??null}});
  }catch(e){faulted=true;throw e;}
 }
 function get(ctx,id){
  guard(ctx);const r=runs.get(id);if(!r)deny('PIPELINE_RUN_DENIED');
  const v=r.record;if(v.review&&!terminal.has(v.state)&&now()>=v.review.expiresAt){v.state='expired';v.review=null;r.pending=null;r.recovery=null;persist(r,'expire');}
  return r;
 }
 function issue(r,state,kind,payload){
  const v=r.record,t=now(),manifest={schema:'eternyx-engineering-pipeline-step-v1',runId:v.id,planHash:v.planHash,kind,nonce:randomUUID(),stageIndex:v.stageIndex,attempt:v.attempt,payload,expiresAt:t+300000};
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
  runs.set(record.id,r);events.set(plan.eventId,record.id);persist(r,'prepare');return view(r);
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

 function validateSnapshot(entry){
  const {record:v,package:pkg,diagnostic,recovery}=entry.snapshot;
  if(!v||!same(v.scope,owner)||v.id!==entry.id||!int(v.stageIndex,0,v.plan?.stages?.length??-1)||!int(v.attempt,1,2)||!Array.isArray(v.history)||v.history.length>6)deny('PIPELINE_JOURNAL_CORRUPT');
  const p=v.plan,rebuilt=compileEngineeringPipeline({eventId:p.eventId,projectId:p.projectId,revision:p.revision,objective:p.objective,files:p.baseline,stages:p.stages});
  if(!same(p,rebuilt)||v.planHash!==hash({scope:owner,plan:p}))deny('PIPELINE_JOURNAL_CORRUPT');
  const current=inspectProjectSource(v.current);
  if(!same(current.files,v.current)||!same(current.files.map(f=>f.path),p.baseline.map(f=>f.path)))deny('PIPELINE_JOURNAL_CORRUPT');
  let passed=0,lastPassed=null;
  for(const h of v.history){
   if(h.stageId!==p.stages[passed]?.id||!int(h.attempt,1,2)||!['passed','blocked'].includes(h.state))deny('PIPELINE_JOURNAL_CORRUPT');
   if(h.evidence){const {resultHash,...body}=h.evidence;if(resultHash!==hash(body))deny('PIPELINE_JOURNAL_CORRUPT');}
   if(h.state==='passed'){
    if(h.evidence?.release?.releaseGate!=='passed')deny('PIPELINE_JOURNAL_CORRUPT');
    passed++;lastPassed=h;
   }
  }
  if(passed!==v.stageIndex||lastPassed&&lastPassed.evidence.release.candidateHash!==hash(current.inventory.entries)||!lastPassed&&!same(v.current,p.baseline))deny('PIPELINE_JOURNAL_CORRUPT');
  if(v.review&&(hash(v.review.manifest)!==v.review.reviewHash||v.review.manifest.runId!==v.id||v.review.manifest.planHash!==v.planHash))deny('PIPELINE_JOURNAL_CORRUPT');
  if(v.state==='completed'){
   if(!pkg||!v.result||passed!==p.stages.length)deny('PIPELINE_JOURNAL_CORRUPT');
   const {resultHash,...body}=v.result;
   if(resultHash!==hash(body)||body.planHash!==v.planHash||body.packageHash!==pkg.packageHash||verifyProjectReleasePackage(pkg).resultHash!==body.finalReceiptHash||!same(pkg.manifest.scope,owner)||!same(pkg.manifest.plan.before,p.baseline)||!same(pkg.manifest.plan.after,v.current))deny('PIPELINE_JOURNAL_CORRUPT');
  }else if(pkg||v.result)deny('PIPELINE_JOURNAL_CORRUPT');
  return {record:copy(v),package:copy(pkg),diagnostic:copy(diagnostic),recovery:copy(recovery),pending:null,head:entry.head};
 }
 function reopen(){
  if(!journal)return;
  const entries=journal.load(owner);
  if(entries.length>maxRuns)deny('PIPELINE_CAPACITY');
  for(const entry of entries){
   const r=validateSnapshot(entry),v=r.record;
   if(runs.has(v.id)||events.has(v.plan.eventId))deny('PIPELINE_JOURNAL_CORRUPT');
   runs.set(v.id,r);events.set(v.plan.eventId,v.id);
   if(terminal.has(v.state))continue;
   // The previous approved operation may have reached the model. Never replay
   // it silently. Fence the previous handle and invalidate every old approval.
   if(entry.action==='begin:cancel'){v.state='cancelled';v.review=null;r.recovery=null;persist(r,'recover-open');continue;}
   if(v.state!=='awaiting_recovery')r.recovery={priorState:v.state,priorReview:copy(v.review),interrupted:entry.action.startsWith('begin:')?entry.action.slice(6):null,checkpointHash:entry.head};
   if(!r.recovery)deny('PIPELINE_JOURNAL_CORRUPT');
   issue(r,'awaiting_recovery','recover',{priorState:r.recovery.priorState,interrupted:r.recovery.interrupted,checkpointHash:r.recovery.checkpointHash,preservedStages:v.stageIndex});
   persist(r,'recover-open');
  }
 }
 function recover(ctx,approval){
  const r=approve(ctx,approval,'awaiting_recovery','RECOVER'),v=r.record,q=r.recovery;
  if(!q)deny('PIPELINE_JOURNAL_CORRUPT');
  r.recovery=null;v.review=null;
  if(q.priorState==='awaiting_plan'){
   issue(r,'awaiting_plan','start',{planHash:v.planHash,stages:v.plan.stages.map(s=>({id:s.id,dependsOn:s.dependsOn,paths:s.paths}))});
  }else if(q.priorState==='awaiting_inference'){
   if(q.interrupted==='infer')retryOrBlock(r,{kind:'interrupted_inference'});
   else inferenceReview(r);
  }else if(q.priorState==='awaiting_validation'){
   const payload=q.priorReview?.manifest?.payload,previous=payload?.releaseReview;
   if(!previous||previous.reviewHash!==hash(previous.manifest))deny('PIPELINE_JOURNAL_CORRUPT');
   const changes=previous.manifest.plan.patchManifest.changes.map(c=>({path:c.path,content:c.after}));
   const pending=engineFor(v,changes,assertionsThrough(v));
   if(!same(pending.review.manifest,previous.manifest))deny('PIPELINE_JOURNAL_CORRUPT');
   r.pending={...pending,proposalHash:payload.proposalHash};
   issue(r,'awaiting_validation','validate',{stageId:v.plan.stages[v.stageIndex].id,proposalHash:r.pending.proposalHash,releaseReview:pending.review});
  }else if(q.priorState==='awaiting_final')prepareFinal(r);
  else{v.state='failed';v.error='PIPELINE_RECOVERY_UNSUPPORTED';}
  return view(r);
 }
 function tracked(name,fn,state,verb){
  return (ctx,approval)=>{
   if(!journal)return fn(ctx,approval);
   const r=approve(ctx,approval,state,verb);
   if(name==='infer'&&busy)deny('PIPELINE_BUSY');
   // The intent is committed before invoking the adapter or trusted checker.
   // Any ambiguous failure leaves the journal at the last durable intent.
   persist(r,'begin:'+name,approval.reviewHash);
   let result;
   try{result=fn(ctx,approval);}catch(e){faulted=true;throw e;}
   if(result&&typeof result.then==='function')return result.then(value=>{persist(r,'end:'+name);return value;},e=>{faulted=true;throw e;});
   persist(r,'end:'+name);return result;
  };
 }
 function trackedCancel(ctx,id){
  if(!journal)return cancel(ctx,id);
  const r=get(ctx,id);if(terminal.has(r.record.state))deny('PIPELINE_RUN_INACTIVE');
  persist(r,'begin:cancel');
  const result=cancel(ctx,id);r.recovery=null;persist(r,'end:cancel');return result;
 }
 reopen();
 return Object.freeze({prepare,start:tracked('start',start,'awaiting_plan','START'),propose:tracked('infer',propose,'awaiting_inference','INFER'),validate:tracked('validate',validate,'awaiting_validation','VALIDATE'),finalize:tracked('finalize',finalize,'awaiting_final','FINALIZE'),recover:tracked('recover',recover,'awaiting_recovery','RECOVER'),cancel:trackedCancel,verify,exportRelease,history,inspect:(ctx,id)=>view(get(ctx,id)),journal:(ctx,id)=>{guard(ctx);if(!journal)deny('PIPELINE_JOURNAL_LOCKED');return journal.inspect(ctx,id).entries;}});
}
