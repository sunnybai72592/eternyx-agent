import {createIntelligenceOS} from './intelligence-os.mjs';
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=()=>{throw Error('INVALID_OPERATIONS_REQUEST');};
export function createOperations({clock=Date.now,queueStore=null}={}){
 const scope={actor:'local-operator',tenant:'local',businessId:'synthetic-store',sellerId:'synthetic-seller'};
 const os=createIntelligenceOS({mode:'local-rehearsal',scope,clock});
 const q=queueStore?.scope({actor:scope.actor,tenant:scope.tenant})??null;
 let dispatch=null,closed=false;
 async function handle(path,body){
  if(closed)deny();
  switch(path){
   case '/api/operations/catalog':if(!exact(body,[]))deny();return {capabilities:os.catalog(),queueEnabled:!!q,scope};
   case '/api/operations/prepare':return os.prepare(body);
   case '/api/operations/execute':return os.execute(body);
   case '/api/operations/cancel':if(!exact(body,['id']))deny();return os.cancel(body.id);
   case '/api/operations/inspect':if(!exact(body,['id']))deny();return os.inspect(body.id);
  }
  if(!q)throw Error('OBJECTIVE_QUEUE_DISABLED');
  switch(path){
   case '/api/operations/queue/list':if(!exact(body,[]))deny();return {records:q.list()};
   case '/api/operations/queue/submit':return q.submitMission(body);
   case '/api/operations/queue/approve':return q.approve(body);
   case '/api/operations/queue/cancel':if(!exact(body,['id']))deny();return q.cancel(body.id);
   case '/api/operations/queue/dispatch':
    if(!exact(body,['confirmation'])||body.confirmation!=='DISPATCH_NEXT_APPROVED')deny();
    if(dispatch)throw Error('OBJECTIVE_QUEUE_BUSY');
    dispatch=q.dispatchNext();try{return {record:await dispatch};}finally{dispatch=null;}
   case '/api/operations/queue/recover':
    if(!exact(body,['confirmation'])||body.confirmation!=='MARK_EXPIRED_CLAIMS_INTERRUPTED'||dispatch)deny();
    return q.recoverExpired();
   default:deny();
  }
 }
 async function close(){closed=true;try{await dispatch;}finally{os.close();}}
 return Object.freeze({handle,close});
}
