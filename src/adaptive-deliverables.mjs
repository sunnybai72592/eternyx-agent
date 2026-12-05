import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {openDurableAdaptiveMissions,verifyDurableAdaptiveResult,openDurableSpecialistMissions,verifyDurableSpecialistResult} from './durable-knowledge-missions.mjs';
import {openArtifactLedger} from './artifact-ledger.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const file=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const text=r=>JSON.stringify(r)+'\n';
function validReport(r,owner,schema,reviewSchema,verifyResult){
 try{
  return exact(r,['schema','eventId','file','missionManifest','missionResult','historicalSnapshot','sourceAuthenticityVerified'])&&
   r.schema===schema&&label(r.eventId)&&file(r.file)&&r.historicalSnapshot===true&&r.sourceAuthenticityVerified===false&&
   r.missionManifest.schema===reviewSchema&&same(r.missionManifest.scope,owner)&&
   verifyResult(r.missionManifest,r.missionResult);
 }catch{return false;}
}
// A completed reviewed native mission is the only admitted report source.
// Publication has a separate exact review and create-only durable claim.
export function openAdaptiveDeliverables(path,options){return openReviewedDeliverables(path,options,false);}
export function openSpecialistDeliverables(path,options){return openReviewedDeliverables(path,options,true);}
function openReviewedDeliverables(path,{mode='locked',root,scope,memoryStore,missionPath,allowedFiles=[],clock=Date.now}={},specialist){
 const schema=specialist?'eternyx-specialist-deliverable-v1':'eternyx-adaptive-deliverable-v1';
 const reviewSchema=specialist?'eternyx-durable-specialist-v1':'eternyx-durable-adaptive-v1';
 const verifyResult=specialist?verifyDurableSpecialistResult:verifyDurableAdaptiveResult;
 const eventKey=id=>hash([schema,id]);
 if(mode!=='local-rehearsal')deny('ADAPTIVE_DELIVERABLE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(label)||!Array.isArray(allowedFiles)||!allowedFiles.length||!allowedFiles.every(file))deny('ADAPTIVE_DELIVERABLE_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant};
 const missions=(specialist?openDurableSpecialistMissions:openDurableAdaptiveMissions)(missionPath,{mode:'offline-review',scope:owner,memoryStore,clock});
 let ledger;
 try{ledger=openArtifactLedger(path,{mode,root,scope:owner,allowedFiles,clock});}
 catch(e){missions.close();throw e;}
 const prepared=new Map();let closed=false;
 function check(ctx){if(closed)deny('ADAPTIVE_DELIVERABLE_CLOSED');if(!same(ctx,owner))deny('ADAPTIVE_DELIVERABLE_SCOPE');}
 function prepareMission(ctx,input){check(ctx);return missions.prepare(input);}
 async function executeMission(ctx,req){check(ctx);return missions.execute(req);}
 function inspectMission(ctx,eventId){check(ctx);return missions.inspect(eventId);}
 function cancelMission(ctx,eventId){check(ctx);return missions.cancel(eventId);}
 function recoverMission(ctx,req){check(ctx);return missions.recover(req);}
 function listMissions(ctx){check(ctx);return missions.list();}
 function verifiedMission(eventId){
  const r=missions.inspect(eventId);
  if(r.state!=='completed'||!verifyResult(r.manifest,r.result))deny('ADAPTIVE_DELIVERABLE_MISSION_REQUIRED');
  return r;
 }
 function inspectReport(id){
  const record=ledger.inspect(id),m=record.manifest;
  let report;try{report=JSON.parse(m.content);}catch{deny('ADAPTIVE_DELIVERABLE_EVIDENCE');}
  if(!validReport(report,owner,schema,reviewSchema,verifyResult)||m.eventId!==eventKey(report.eventId)||m.file!==report.file||m.content!==text(report)||m.bytes!==Buffer.byteLength(m.content)||m.sha256!==sha(m.content)||record.reviewHash!==hash(m))deny('ADAPTIVE_DELIVERABLE_EVIDENCE');
  return {record,report};
 }
 function preparePublication(ctx,req){
  check(ctx);
  if(!exact(req,['missionEventId','eventId','file'])||!label(req.missionEventId)||!label(req.eventId)||!file(req.file))deny('ADAPTIVE_DELIVERABLE_REQUEST');
  const mission=verifiedMission(req.missionEventId);
  const report={schema,eventId:req.eventId,file:req.file,missionManifest:mission.manifest,missionResult:mission.result,historicalSnapshot:true,sourceAuthenticityVerified:false};
  const content=text(report);
  if(!validReport(report,owner,schema,reviewSchema,verifyResult))deny('ADAPTIVE_DELIVERABLE_EVIDENCE');
  if(Buffer.byteLength(content)>65536)deny('ADAPTIVE_DELIVERABLE_SIZE');
  const r=ledger.prepare({eventId:eventKey(req.eventId),file:req.file,content}),v=inspectReport(r.id);
  if(!same(v.report,report))deny('ADAPTIVE_DELIVERABLE_EVIDENCE');
  if(r.state==='awaiting_review')prepared.set(r.id,req.missionEventId);
  return v;
 }
 function publish(ctx,req){
  check(ctx);if(!exact(req,['id','reviewHash','confirmation']))deny('ADAPTIVE_DELIVERABLE_APPROVAL');
  const {record,report}=inspectReport(req.id);
  if(record.state!=='awaiting_review')deny('ADAPTIVE_DELIVERABLE_INACTIVE');
  if(req.reviewHash!==record.reviewHash||req.confirmation!=='APPROVE '+record.reviewHash)deny('ADAPTIVE_DELIVERABLE_APPROVAL');
  const eventId=prepared.get(record.id);
  if(!eventId)deny('ADAPTIVE_DELIVERABLE_FRESH_REVIEW_REQUIRED');
  const mission=verifiedMission(eventId);
  if(!same(mission.manifest,report.missionManifest)||!same(mission.result,report.missionResult))deny('ADAPTIVE_DELIVERABLE_EVIDENCE');
  ledger.execute(req);prepared.delete(record.id);return inspectReport(record.id);
 }
 function inspectPublication(ctx,id){check(ctx);return inspectReport(id);}
 function verifyPublication(ctx,id,receipt){check(ctx);inspectReport(id);return ledger.verifyReceipt(id,receipt);}
 function observe(ctx,id,consent){check(ctx);inspectReport(id);return ledger.observe(id,consent);}
 function cancelPublication(ctx,id){check(ctx);inspectReport(id);ledger.cancel(id);prepared.delete(id);return inspectReport(id);}
 function assessMission(ctx,id){check(ctx);return missions.assess(id);}
 function verifyMissionReceipt(ctx,id,result){check(ctx);return missions.verifyReceipt(id,result);}
 function close(){if(closed)return;missions.close();ledger.close();prepared.clear();closed=true;}
 return Object.freeze({prepareMission,executeMission,inspectMission,cancelMission,recoverMission,listMissions,preparePublication,publish,inspectPublication,verifyPublication,observe,cancelPublication,close,...(specialist?{assessMission,verifyMissionReceipt}:{})});
}
