import {createCrudApplicationAcceptance} from './persistent-application-acceptance.mjs';
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=code=>{throw Error(code);};
// Inherit the loopback server's Host, Origin, token and account-preview boundary.
// Scope labels are fixed, not caller-provided authentication.
export function createEngineeringAPI({enabled=false,clock=Date.now}={}){
 if(typeof enabled!=='boolean')deny('INVALID_ENGINEERING_CONFIG');
 const scope={actor:'local-operator',tenant:'local'};
 const app=enabled?createCrudApplicationAcceptance({mode:'local-rehearsal',scope,clock}):null;
 let selected=null,pending=null,closed=false;
 const view=()=>selected?app.inspect(scope,selected):null;
 const verified=r=>{
  if(r?.state==='completed'&&!app.verify(scope,r.id,r.result))deny('ENGINEERING_RECEIPT_INVALID');
  return r;
 };
 async function handle(path,body){
  if(closed)deny('ENGINEERING_CLOSED');
  if(path==='/api/engineering/status'){
   if(!exact(body,[]))deny('ENGINEERING_REQUEST_INVALID');
   return {enabled,record:app?verified(view()):null,capacity:app?app.status(scope):null};
  }
  if(!app)deny('ENGINEERING_DISABLED');
  if(path==='/api/engineering/prepare'){
   if(pending||['awaiting_review','running','cancelling'].includes(view()?.state))deny('ENGINEERING_REVIEW_PENDING');
   const record=app.prepare(scope,body);selected=record.id;return verified(record);
  }
  const keys=['/api/engineering/execute','/api/engineering/export'].includes(path)?['id','reviewHash','confirmation']:['id'];
  if(!exact(body,keys)||typeof body.id!=='string'||body.id!==selected)deny('ENGINEERING_REQUEST_INVALID');
  switch(path){
   case '/api/engineering/inspect':return verified(view());
   case '/api/engineering/export':return app.exportPackage(scope,body);
   case '/api/engineering/cancel':return app.cancel(scope,body.id);
   case '/api/engineering/execute':{
    if(pending)deny('APP_BUSY');
    const work=app.execute(scope,body);pending=work;
    try{return verified(await work);}finally{pending=null;}
   }
   default:deny('ENGINEERING_REQUEST_INVALID');
  }
 }
 async function close(){
  closed=true;
  const state=view()?.state;
  if(app&&['awaiting_review','running','cancelling'].includes(state))app.cancel(scope,selected);
  if(pending)await pending.catch(()=>{});
 }
 return Object.freeze({handle,close});
}
