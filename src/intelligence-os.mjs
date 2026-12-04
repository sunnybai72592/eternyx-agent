import {createPlanner} from './planner.mjs';
import {createConversation} from './conversation.mjs';
import {createIntelligenceKernel} from './intelligence-kernel.mjs';
import {createModelRouter} from './model-router.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
// Optional model layer; deterministic kernel remains usable without any model.
export function createIntelligenceOS({mode='locked',scope,modelConfig=null,universePublicKey=null,collectiveAssetId=null,clock=Date.now,maxRuns=16}={}){
 if(mode!=='local-rehearsal')deny('INTELLIGENCE_OS_LOCKED');
 const kernel=createIntelligenceKernel({mode,scope,clock,maxRuns,universePublicKey,collectiveAssetId});
 const router=modelConfig===null?null:createModelRouter({...modelConfig,mode});
 const routes=router?.status().routes??{};
 const planner=Object.hasOwn(routes,'planning')?createPlanner(router.adapter('planning')):null;
 const chat=Object.hasOwn(routes,'chat')?createConversation(router.adapter('chat')):null;
 const objectives=new Map();let closed=false,planningActive=false;
 const enabled=()=>{if(closed)deny('INTELLIGENCE_OS_CLOSED');};
 const copy=v=>structuredClone(v);
 function view(r){const review=r.reviewId?kernel.inspect(r.reviewId):null;return copy({eventId:r.eventId,objective:r.objective,state:r.state==='proposed'&&review?.state!=='awaiting_review'?review.state:r.state,reason:r.reason,review,executed:review?.state==='completed'});}
 async function plan(request){
  enabled();
  if(!planner)deny('OS_PLANNING_DISABLED');
  if(!exact(request,['eventId','objective','consent'])||!label(request.eventId)||request.eventId.length>62||typeof request.objective!=='string'||!request.objective.trim()||!request.objective.isWellFormed()||Buffer.byteLength(request.objective,'utf8')>2000||request.consent!=='USE_CONFIGURED_LOCAL_MODEL_ONCE')deny('INVALID_OS_OBJECTIVE');
  const {eventId,objective}=request;
  if(objectives.has(eventId)){
   const r=objectives.get(eventId);if(r.objective!==objective)deny('OS_EVENT_CONFLICT');return view(r);
  }
  if(objectives.size>=maxRuns)deny('OS_OBJECTIVE_CAPACITY');
  // One planner at a time; denied admission does not burn an event slot.
  if(planningActive)deny('OS_PLANNING_BUSY');
  const r={eventId,objective,state:'planning',reason:null,reviewId:null};objectives.set(eventId,r);planningActive=true;
  try{
   const p=await planner.plan(objective);
   if(closed||r.state==='cancelled')return view(r);
   if(p.status==='unsupported'){r.state='unsupported';r.reason=p.reason;}
   else{
    // Separate event namespace prevents model plans colliding with manual IDs.
    const review=kernel.prepare({eventId:'p-'+eventId,capability:'compute.mission',input:p.mission});
    r.reviewId=review.id;r.state='proposed';
   }
  }catch{if(r.state!=='cancelled'){r.state='failed';r.reason='OS_PLANNING_FAILED';}}finally{planningActive=false;}
  return view(r);
 }
 function prepare(request){
  enabled();
  if(!exact(request,['eventId','capability','input'])||!label(request.eventId)||request.eventId.length>62)deny('INVALID_OS_MANUAL_REQUEST');
  return kernel.prepare({...request,eventId:'m-'+request.eventId});
 }
 function cancelObjective(eventId){
  enabled();const r=objectives.get(eventId);if(!r)deny('OS_OBJECTIVE_DENIED');
  if(r.state==='planning'){r.state='cancelled';}
  else if(r.state==='proposed'){kernel.cancel(r.reviewId);r.state='cancelled';}
  else deny('OS_OBJECTIVE_INACTIVE');
  return view(r);
 }
 function close(){
  if(closed)return;closed=true;router?.close();
  for(const r of objectives.values())if(r.state==='planning')r.state='cancelled';
  for(const r of kernel.status())if(r.state==='awaiting_review')kernel.cancel(r.id);
 }
 return Object.freeze({catalog:kernel.catalog,prepare,plan,cancelObjective,execute:r=>{enabled();return kernel.execute(r);},cancel:id=>{enabled();return kernel.cancel(id);},inspect:kernel.inspect,
  reply:async body=>{enabled();if(!chat)deny('OS_CHAT_DISABLED');return chat.reply(body);},
  status:()=>({closed,model:router?.status()??null,objectives:[...objectives.values()].map(view),runs:kernel.status()}),close});
}
