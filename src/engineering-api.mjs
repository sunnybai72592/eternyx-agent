import {createCrudApplicationAcceptance} from './persistent-application-acceptance.mjs';
import {createRelationalApplicationRuntime} from './relational-application-runtime.mjs';
import {createApplicationUpgradeEngine} from './schema-migration-engine.mjs';
import {createProjectReleaseEngine} from './project-release-engine.mjs';
import {verifyEngineeringCheckpoint} from './engineering-registry.mjs';
import {createEngineeringPipeline} from './engineering-pipeline.mjs';
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=code=>{throw Error(code);};
// Inherit the loopback server's Host, Origin, token and account-preview boundary.
// Scope labels are fixed, not caller-provided authentication.
export function createEngineeringAPI({enabled=false,clock=Date.now,registry=null,pipelineAdapter=null,pipelineJournal=null}={}){
 if(pipelineJournal!==null&&pipelineAdapter===null)deny('PIPELINE_JOURNAL_LOCKED');
 if(pipelineAdapter!==null&&!enabled)deny('PIPELINE_LOCKED');
 if(registry!==null&&!enabled)deny('REGISTRY_LOCKED');
 if(typeof enabled!=='boolean')deny('INVALID_ENGINEERING_CONFIG');
 const scope={actor:'local-operator',tenant:'local'};
 const app=enabled?createCrudApplicationAcceptance({mode:'local-rehearsal',scope,clock}):null;
 const relational=enabled?createRelationalApplicationRuntime({mode:'local-rehearsal',scope,clock}):null;
 const upgrades=enabled?createApplicationUpgradeEngine({mode:'local-rehearsal',scope,clock}):null;
 const projects=enabled?createProjectReleaseEngine({mode:'local-rehearsal',scope,clock}):null;
 const pipeline=pipelineAdapter===null?null:createEngineeringPipeline({mode:'local-rehearsal',scope,adapter:pipelineAdapter,clock,journal:pipelineJournal});
 let selected=null,engine=app,pending=null,closed=false,pipelineSelected=null,pipelinePending=null;
 if(pipelineJournal&&pipeline){const h=pipeline.history(scope);pipelineSelected=h.find(r=>!['completed','blocked','failed','cancelled','expired'].includes(r.state))?.id??h[0]?.id??null;}
 const pipelineView=()=>pipelineSelected?pipeline.inspect(scope,pipelineSelected):null;
 const terminalPipeline=new Set(['completed','blocked','failed','cancelled','expired']);
 const pipelineActive=()=>!!pipelinePending||!!pipelineSelected&&!terminalPipeline.has(pipelineView().state);
 const view=()=>selected?engine.inspect(scope,selected):null;
 const verified=r=>{
  if(r?.state==='completed'&&!engine.verify(scope,r.id,r.result))deny('ENGINEERING_RECEIPT_INVALID');
  return r;
 };
 async function handle(path,body){
  if(closed)deny('ENGINEERING_CLOSED');
  if(path==='/api/engineering/status'){
   if(!exact(body,[]))deny('ENGINEERING_REQUEST_INVALID');
   return {enabled,record:app?verified(view()):null,capacity:engine?engine.status(scope):null};
  }
  if(path==='/api/engineering/pipeline-status'){
   if(!exact(body,[]))deny('ENGINEERING_REQUEST_INVALID');
   return {enabled:!!pipeline,record:pipelineView(),pending:!!pipelinePending,durable:!!pipelineJournal,history:pipeline?pipeline.history(scope):[]};
  }
  if(!app)deny('ENGINEERING_DISABLED');
  if(path.startsWith('/api/engineering/pipeline-')){
   if(!pipeline)deny('PIPELINE_LOCKED');
   const need=keys=>{if(!exact(body,keys))deny('ENGINEERING_REQUEST_INVALID');};
   const normalIdle=()=>{if(pending||['awaiting_review','running','cancelling'].includes(view()?.state))deny('ENGINEERING_REVIEW_PENDING');};
   const checked=r=>{if(r?.state==='completed'&&!pipeline.verify(scope,r.id,r.result))deny('ENGINEERING_RECEIPT_INVALID');return r;};
   if(path==='/api/engineering/pipeline-prepare'){
    normalIdle();if(pipelineActive())deny('ENGINEERING_REVIEW_PENDING');
    const record=pipeline.prepare(scope,body);pipelineSelected=record.id;return checked(record);
   }
   if(path==='/api/engineering/pipeline-select'){
    normalIdle();need(['id']);if(pipelineActive())deny('ENGINEERING_REVIEW_PENDING');
    const record=pipeline.inspect(scope,body.id);
    if(!terminalPipeline.has(record.state)&&record.state!=='awaiting_recovery')deny('PIPELINE_RUN_INACTIVE');
    pipelineSelected=record.id;return checked(record);
   }
   if(path==='/api/engineering/pipeline-journal'){need(['id']);return {entries:pipeline.journal(scope,body.id)};}
   const keys=path==='/api/engineering/pipeline-cancel'?['id']:path==='/api/engineering/pipeline-export'?['id','resultHash','confirmation']:['id','reviewHash','confirmation'];
   need(keys);
   if(!pipelineSelected||body.id!==pipelineSelected)deny('ENGINEERING_REQUEST_INVALID');
   if(path==='/api/engineering/pipeline-cancel')return pipeline.cancel(scope,body.id);
   normalIdle();
   if(pipelinePending)deny('PIPELINE_BUSY');
   switch(path){
    case '/api/engineering/pipeline-recover':return checked(pipeline.recover(scope,body));
    case '/api/engineering/pipeline-start':return checked(pipeline.start(scope,body));
    case '/api/engineering/pipeline-infer':{
     const work=pipeline.propose(scope,body);pipelinePending=work;
     try{return checked(await work);}finally{pipelinePending=null;}
    }
    case '/api/engineering/pipeline-validate':return checked(pipeline.validate(scope,body));
    case '/api/engineering/pipeline-finalize':return checked(pipeline.finalize(scope,body));
    case '/api/engineering/pipeline-export':return pipeline.exportRelease(scope,body);
    default:deny('ENGINEERING_REQUEST_INVALID');
   }
  }
  // Read-only registry and history queries remain available. No ordinary
  // application review, publication or restoration can replace an active mission.
  if(pipelineActive()&&!['/api/engineering/registry-list','/api/engineering/registry-history','/api/engineering/registry-inspect','/api/engineering/registry-compare','/api/engineering/project-history','/api/engineering/inspect'].includes(path))deny('ENGINEERING_REVIEW_PENDING');
  if(path==='/api/engineering/registry-list'){
   if(!exact(body,[]))deny('ENGINEERING_REQUEST_INVALID');
   return {enabled:!!registry,projects:registry?registry.list(scope):[]};
  }
  if(path.startsWith('/api/engineering/registry-')){
   if(!registry)deny('REGISTRY_LOCKED');
   const terminal=()=>{if(pending||['awaiting_review','running','cancelling'].includes(view()?.state))deny('ENGINEERING_REVIEW_PENDING');};
   const need=keys=>{if(!exact(body,keys))deny('ENGINEERING_REQUEST_INVALID');};
   const selectedPackage=()=>{
    const r=view();
    if(engine!==projects||r?.state!=='completed'||r.result?.release.releaseGate!=='passed'||body.id!==selected||body.reviewHash!==r.reviewHash)deny('PROJECT_RELEASE_BLOCKED');
    return projects.exportRelease(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
   };
   switch(path){
    case '/api/engineering/registry-history':
     need(['projectId']);return {records:registry.history(scope,body.projectId)};
    case '/api/engineering/registry-inspect':
     need(['projectId','revision']);return registry.inspect(scope,body.projectId,body.revision);
    case '/api/engineering/registry-compare':
     need(['projectId','from','to']);return registry.compare(scope,body.projectId,body.from,body.to);
    case '/api/engineering/registry-publish-preview':{
     terminal();need(['id','reviewHash']);const pkg=selectedPackage(),p=pkg.manifest.plan;
     const head=registry.list(scope).find(x=>x.projectId===p.projectId)??null;
     return {projectId:p.projectId,revision:p.targetRevision,packageHash:pkg.packageHash,expectedHead:head?.packageHash??null,headRevision:head?.revision??null,reviewHash:pkg.reviewHash};
    }
    case '/api/engineering/registry-publish':{
     terminal();need(['id','reviewHash','packageHash','expectedHead','confirmation']);
     const pkg=selectedPackage();
     if(body.packageHash!==pkg.packageHash)deny('REGISTRY_APPROVAL_REQUIRED');
     return registry.publish(scope,{package:pkg,expectedHead:body.expectedHead,confirmation:body.confirmation});
    }
    case '/api/engineering/registry-checkpoint':
     terminal();need(['projectId','expectedHead','confirmation']);return registry.checkpoint(scope,body);
    case '/api/engineering/registry-restore-preview':{
     terminal();need(['checkpoint']);const verified=verifyEngineeringCheckpoint(body.checkpoint,scope);
     if(registry.list(scope).some(x=>x.projectId===verified.projectId))deny('REGISTRY_RESTORE_TARGET_EXISTS');
     return {...verified,checkpointHash:body.checkpoint.checkpointHash};
    }
    case '/api/engineering/registry-restore':
     terminal();need(['checkpoint','confirmation']);return registry.restore(scope,body);
    default:deny('ENGINEERING_REQUEST_INVALID');
   }
  }
  if(path==='/api/engineering/project-history'){
   if(!exact(body,[]))deny('ENGINEERING_REQUEST_INVALID');
   return {records:projects.history(scope)};
  }
  if(path==='/api/engineering/select-project'){
   if(!exact(body,['id'])||typeof body.id!=='string')deny('ENGINEERING_REQUEST_INVALID');
   if(pending||['awaiting_review','running','cancelling'].includes(view()?.state))deny('ENGINEERING_REVIEW_PENDING');
   const record=projects.inspect(scope,body.id);
   if(!['completed','failed','expired','cancelled'].includes(record.state))deny('PROJECT_RUN_INACTIVE');
   const checked=record.state==='completed'?projects.verify(scope,record.id,record.result):true;
   if(!checked)deny('ENGINEERING_RECEIPT_INVALID');
   engine=projects;selected=record.id;return verified(record);
  }
  if(['/api/engineering/prepare','/api/engineering/prepare-relational','/api/engineering/prepare-upgrade','/api/engineering/prepare-project'].includes(path)){
   if(pending||['awaiting_review','running','cancelling'].includes(view()?.state))deny('ENGINEERING_REVIEW_PENDING');
   const next=path==='/api/engineering/prepare-project'?projects:path==='/api/engineering/prepare-upgrade'?upgrades:path==='/api/engineering/prepare-relational'?relational:app;
   const record=next.prepare(scope,body);engine=next;selected=record.id;return verified(record);
  }
  const keys=['/api/engineering/execute','/api/engineering/export'].includes(path)?['id','reviewHash','confirmation']:['id'];
  if(!exact(body,keys)||typeof body.id!=='string'||body.id!==selected)deny('ENGINEERING_REQUEST_INVALID');
  switch(path){
   case '/api/engineering/inspect':return verified(view());
   case '/api/engineering/export':return engine.exportPackage(scope,body);
   case '/api/engineering/cancel':return engine.cancel(scope,body.id);
   case '/api/engineering/execute':{
    if(pending)deny('APP_BUSY');
    const work=Promise.resolve(engine.execute(scope,body));pending=work;
    try{return verified(await work);}finally{pending=null;}
   }
   default:deny('ENGINEERING_REQUEST_INVALID');
  }
 }
 async function close(){
  closed=true;
  const state=view()?.state;
  if(engine&&['awaiting_review','running','cancelling'].includes(state))engine.cancel(scope,selected);
  if(pending)await pending.catch(()=>{});
  // Durable pending reviews are recovered under a fresh approval after restart.
  // In-flight requests still drain before the owner closes the journal.
  if(!pipelineJournal&&pipelineSelected&&!terminalPipeline.has(pipelineView().state))pipeline.cancel(scope,pipelineSelected);
  if(pipelinePending)await pipelinePending.catch(()=>{});
 }
 return Object.freeze({handle,close});
}
