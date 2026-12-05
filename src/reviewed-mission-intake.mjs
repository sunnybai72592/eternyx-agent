import {createHash,randomUUID} from 'node:crypto';
import {createPlanner} from './planner.mjs';
import {createMissionRuntime,validateMission,verifyLocalReceipt} from './core.mjs';
const fail=c=>{throw new Error(c)};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const tools=['math.sum','math.summary','text.stats','text.find','data.columnTotals'];
// Trusted local operator only. Evidence is review metadata, not model instructions.
export function createReviewedIntake({adapter,context,clock=Date.now,maxTasks=8}={}){
 if(!exact(context,['actor','tenant','resource'])||!label(context.actor)||!label(context.tenant)||context.resource!=='local-compute')fail('INVALID_SCOPE');
 if(!Number.isInteger(maxTasks)||maxTasks<1||maxTasks>8)fail('INVALID_BUDGET');
 const owner=structuredClone(context),planner=createPlanner(adapter),runtime=createMissionRuntime({clock}),id=randomUUID();
 let state='new',review=null,grant=null,result=null;
 const snapshot=()=>structuredClone({id,state,review,result,expiresAt:grant?.expiresAt??null});
 const requireState=s=>{if(state!==s)fail('INVALID_STATE')};
 async function prepare(request){
  requireState('new');
  if(!exact(request,['objective','evidenceIds'])||typeof request.objective!=='string'||!request.objective.trim()||request.objective.length>2000||!Array.isArray(request.evidenceIds)||request.evidenceIds.length>16||Array.from(request.evidenceIds).some(x=>!label(x))||new Set(request.evidenceIds).size!==request.evidenceIds.length)fail('INVALID_REQUEST');
  const input=structuredClone(request);
  state='planning';
  try{
   const p=await planner.plan(input.objective);
   if(state==='cancelled')return snapshot();
   if(p.status==='unsupported'){state='unsupported';return snapshot()}
   validateMission(p.mission);
   if(p.mission.tasks.length>maxTasks)fail('BUDGET_EXCEEDED');
   const body={id,owner,mission:p.mission,evidenceIds:input.evidenceIds,limits:{maxTasks,costUsd:0},allocations:p.mission.tasks.map(t=>({taskId:t.id,worker:'local-deterministic',tool:t.tool}))};
   review={...body,reviewHash:hash(body)};state='awaiting_review';
  }catch(e){if(state!=='cancelled')state='failed';throw e}
  return snapshot();
 }
 function approve(expected,ttlMs=60000){
  requireState('awaiting_review');
  if(expected!==review.reviewHash)fail('REVIEW_MISMATCH');
  grant=runtime.approve(owner,review.mission,ttlMs);state='approved';return snapshot();
 }
 function execute(){
  requireState('approved');state='executing';
  try{
   const r=runtime.execute(owner,grant.grantId,review.mission);
   if(r.status!=='completed'||r.receipts.length!==review.mission.tasks.length||!review.mission.tasks.every((t,i)=>verifyLocalReceipt(t,r.receipts[i])))fail('VERIFICATION_FAILED');
   result={reviewHash:review.reviewHash,execution:r};state='completed';
  }catch(e){state='failed';throw e}
  return snapshot();
 }
 function cancel(){
  if(!['new','planning','awaiting_review','approved'].includes(state))fail('INVALID_STATE');
  if(state==='approved'){try{runtime.revoke(owner,grant.grantId)}catch(e){if(e.message!=='GRANT_EXPIRED')throw e}}
  state='cancelled';return snapshot();
 }
 return Object.freeze({prepare,approve,execute,cancel,snapshot,capabilities:()=>tools.map(tool=>({tool,worker:'local-deterministic',costUsd:0}))});
}
