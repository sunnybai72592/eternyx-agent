import {createReviewedIntake} from './reviewed-mission-intake.mjs';
import {exportReviewedEvidence} from './reviewed-evidence-export.mjs';
const deny=c=>{throw Error(c)};
export function createEvidenceSession({adapter,context,clock,maxTasks}={}){
 const owner=structuredClone(context);
 const intake=createReviewedIntake({adapter,context:owner,clock,maxTasks});
 let exportCount=0,lastExport=null;
 const snapshot=()=>({...intake.snapshot(),exportCount,lastExport:structuredClone(lastExport)});
 async function prepare(request){await intake.prepare(request);return snapshot()}
 function approve(command,ttlMs){
  const s=intake.snapshot();
  if(s.state!=='awaiting_review'||command!=='APPROVE '+s.review.reviewHash)deny('EXACT_APPROVAL_REQUIRED');
  intake.approve(s.review.reviewHash,ttlMs);return snapshot();
 }
 function execute(){intake.execute();return snapshot()}
 function publish({destination,command}={}){
  const s=intake.snapshot();
  if(s.state!=='completed')deny('MISSION_NOT_COMPLETED');
  if(command!=='EXPORT '+s.review.reviewHash)deny('EXACT_EXPORT_REQUIRED');
  if(exportCount>=8)deny('EXPORT_LIMIT');
  const result=exportReviewedEvidence({record:s,expectedHash:s.review.reviewHash,owner,destination});
  exportCount++;lastExport=result;return snapshot();
 }
 function cancel(){intake.cancel();return snapshot()}
 function controls(){
  const s=intake.snapshot();
  return {canApprove:s.state==='awaiting_review',canExecute:s.state==='approved',canExport:s.state==='completed'&&exportCount<8,approvalCommand:s.state==='awaiting_review'?'APPROVE '+s.review.reviewHash:null,exportCommand:s.state==='completed'&&exportCount<8?'EXPORT '+s.review.reviewHash:null};
 }
 return Object.freeze({prepare,approve,execute,publish,cancel,snapshot,controls,capabilities:intake.capabilities});
}
