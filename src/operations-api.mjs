import {isDeepStrictEqual} from 'node:util';
import {recommendCapability} from './capability-selector.mjs';
import {createIntelligenceOS} from './intelligence-os.mjs';
import security from '../examples/security-snapshot.json' with { type: 'json' };
import enterprise from '../examples/enterprise-snapshot.json' with { type: 'json' };
import commerce from '../examples/commerce-snapshot.json' with { type: 'json' };
import decision from '../examples/decision-problem.json' with { type: 'json' };

const examples = {
 'workflow.prioritize': {snapshots:{enterprise,commerce,security},allocation:{budget:7,highCost:2,normalCost:1,highValue:10,normalValue:1,requireHigh:true}},
 'collective.review': {enterprise,commerce,security},
 'cognitive.optimize': decision,
 'compute.mission': { objective: 'Sample calculation', tasks: [{ id: 'a', tool: 'math.sum', input: { values: [12, 25, 8] } }] },
 'cyber.assess': security,
 'enterprise.analyze': enterprise,
 'commerce.reconcile': commerce,
 'discovery.search': { sources: [{ id: 'a', title: 'Sample', content: 'Local intelligence' }], query: 'intelligence', sourceIds: ['a'] },
 // A single red pixel in an uncompressed 24-bit BMP.
 'perception.inspect': { format: 'bmp24', base64: 'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==' }
};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const deny=()=>{throw Error('INVALID_OPERATIONS_REQUEST');};
export const operatingCycleScope=()=>({actor:'local-operator',tenant:'local',businessId:'synthetic-store',sellerId:'synthetic-seller',assetId:'synthetic-web'});
export function createOperations({clock=Date.now,queueStore=null,cycleStore=null}={}){
 const scope={actor:'local-operator',tenant:'local',businessId:'synthetic-store',sellerId:'synthetic-seller'};
 if(cycleStore!==null&&!isDeepStrictEqual(cycleStore.scope(),operatingCycleScope()))throw Error('CYCLE_SCOPE_DENIED');
 const os=createIntelligenceOS({mode:'local-rehearsal',scope,clock,collectiveAssetId:'synthetic-web'});
 const q=queueStore?.scope({actor:scope.actor,tenant:scope.tenant})??null;
 let dispatch=null,closed=false;
 async function handle(path,body){
  if(closed)deny();
  switch(path){
   case '/api/operations/catalog':if(!exact(body,[]))deny();return {capabilities:os.catalog(),examples:structuredClone(examples),queueEnabled:!!q,cyclesEnabled:!!cycleStore,scope};
   case '/api/operations/recommend':if(!exact(body,['input']))deny();return recommendCapability(body.input,os.catalog());
   case '/api/operations/prepare':return os.prepare(body);
   case '/api/operations/execute':return os.execute(body);
   case '/api/operations/cancel':if(!exact(body,['id']))deny();return os.cancel(body.id);
   case '/api/operations/inspect':if(!exact(body,['id']))deny();return os.inspect(body.id);
  }
  if(path.startsWith('/api/operations/cycles/')){
   if(!cycleStore)throw Error('CYCLE_STORE_DISABLED');
   switch(path){
    case '/api/operations/cycles/list':
     if(!exact(body,[]))deny();
     return {records:cycleStore.list().map(({eventId,sequence,state,createdAt,expiresAt,result})=>({eventId,sequence,state,createdAt,expiresAt,summary:result?{selectedCount:result.workflow.selectedCount,deferredCount:result.workflow.deferredCount,changeCount:result.changes.length,resultHash:result.resultHash}:null}))};
    case '/api/operations/cycles/inspect':{
     if(!exact(body,['eventId'])||typeof body.eventId!=='string')deny();
     const r=cycleStore.list().find(x=>x.eventId===body.eventId);
     if(!r)throw Error('CYCLE_INACTIVE');
     return r;
    }
    case '/api/operations/cycles/submit':return cycleStore.submit(body);
    case '/api/operations/cycles/analyze':return cycleStore.analyze(body);
    case '/api/operations/cycles/cancel':if(!exact(body,['eventId']))deny();return cycleStore.cancel(body.eventId);
    default:deny();
   }
  }
  if(!q)throw Error('OBJECTIVE_QUEUE_DISABLED');
  switch(path){
   case '/api/operations/queue/list':if(!exact(body,[]))deny();return {records:q.list()};
   case '/api/operations/queue/cancellations':
    if(!exact(body,[]))deny();
    return {records:q.listCancellations().map(({id,state,requestedAt,acknowledgedAt})=>({id,state,requestedAt,acknowledgedAt}))};
   case '/api/operations/queue/submit':return q.submitMission(body);
   case '/api/operations/queue/approve':return q.approve(body);
   case '/api/operations/queue/cancel':{
    if(!exact(body,['id']))deny();
    const record=q.inspect(body.id);
    if(record.state!=='running')return q.cancel(body.id);
    // A running claim owned by another process cannot be stopped here. Record
    // a durable request instead; the owning process observes it and stops.
    try{return await q.cancelRunning(body.id);}
    catch(e){if(e.message!=='OBJECTIVE_NOT_RUNNING_HERE')throw e;return q.requestCancellation(body.id);}
   }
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
