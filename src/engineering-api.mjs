import {createCrudApplicationAcceptance} from './persistent-application-acceptance.mjs';
import {createRelationalApplicationRuntime} from './relational-application-runtime.mjs';
import {createApplicationUpgradeEngine} from './schema-migration-engine.mjs';
import {createProjectReleaseEngine} from './project-release-engine.mjs';
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=code=>{throw Error(code);};
// Inherit the loopback server's Host, Origin, token and account-preview boundary.
// Scope labels are fixed, not caller-provided authentication.
export function createEngineeringAPI({enabled=false,clock=Date.now}={}){
 if(typeof enabled!=='boolean')deny('INVALID_ENGINEERING_CONFIG');
 const scope={actor:'local-operator',tenant:'local'};
 const app=enabled?createCrudApplicationAcceptance({mode:'local-rehearsal',scope,clock}):null;
 const relational=enabled?createRelationalApplicationRuntime({mode:'local-rehearsal',scope,clock}):null;
 const upgrades=enabled?createApplicationUpgradeEngine({mode:'local-rehearsal',scope,clock}):null;
 const projects=enabled?createProjectReleaseEngine({mode:'local-rehearsal',scope,clock}):null;
 let selected=null,engine=app,pending=null,closed=false;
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
  if(!app)deny('ENGINEERING_DISABLED');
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
 }
 return Object.freeze({handle,close});
}
