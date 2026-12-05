import {createHash} from 'node:crypto';
import {validateMission,verifyLocalReceipt} from './core.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const deny=c=>{throw Error(c)};
// Offline consistency only; expected review hash must come from a separate trusted record.
export function verifyReviewedIntakeRecord(record,expectedHash,expectedOwner){
 if(!digest(expectedHash)||!exact(expectedOwner,['actor','tenant','resource'])||!label(expectedOwner.actor)||!label(expectedOwner.tenant)||expectedOwner.resource!=='local-compute')deny('INVALID_ANCHOR');
 if(!exact(record,['id','state','review','result','expiresAt'])||record.state!=='completed'||!label(record.id))deny('INVALID_RECORD');
 const r=record.review;
 if(!exact(r,['id','owner','mission','evidenceIds','limits','allocations','reviewHash'])||r.id!==record.id||r.reviewHash!==expectedHash)deny('REVIEW_MISMATCH');
 if(!exact(r.owner,['actor','tenant','resource'])||Object.keys(expectedOwner).some(k=>expectedOwner[k]!==r.owner[k]))deny('SCOPE_MISMATCH');
 const {reviewHash,...body}=r;
 if(hash(body)!==expectedHash)deny('REVIEW_MISMATCH');
 validateMission(r.mission);
 if(!exact(r.limits,['maxTasks','costUsd'])||!Number.isInteger(r.limits.maxTasks)||r.limits.maxTasks<r.mission.tasks.length||r.limits.maxTasks>8||r.limits.costUsd!==0)deny('INVALID_LIMITS');
 if(!Array.isArray(r.evidenceIds)||r.evidenceIds.length>16||Array.from(r.evidenceIds).some(x=>!label(x))||new Set(r.evidenceIds).size!==r.evidenceIds.length)deny('INVALID_EVIDENCE');
 if(!Array.isArray(r.allocations)||r.allocations.length!==r.mission.tasks.length||!r.mission.tasks.every((t,i)=>{const a=r.allocations[i];return exact(a,['taskId','worker','tool'])&&a.taskId===t.id&&a.tool===t.tool&&a.worker==='local-deterministic'}))deny('INVALID_ALLOCATION');
 if(!exact(record.result,['reviewHash','execution'])||record.result.reviewHash!==expectedHash)deny('RESULT_MISMATCH');
 const e=record.result.execution;
 if(!exact(e,['missionId','objective','status','mode','costUsd','authorization','receipts'])||!label(e.missionId)||e.objective!==r.mission.objective||e.status!=='completed'||e.mode!=='local-deterministic'||e.costUsd!==0||e.authorization?.missionHash!==hash(r.mission))deny('INVALID_EXECUTION');
 if(!Array.isArray(e.receipts)||e.receipts.length!==r.mission.tasks.length||!r.mission.tasks.every((t,i)=>verifyLocalReceipt(t,e.receipts[i])))deny('INVALID_RECEIPTS');
 return {schema:'eternyx-reviewed-intake-verification-v1',reviewHash,taskCount:e.receipts.length,evidenceCount:r.evidenceIds.length,costUsd:0,consistent:true,authenticityVerified:false};
}
export function parseReviewedIntakeRecord(text){
 if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>1048576)deny('RECORD_TOO_LARGE');
 return JSON.parse(text);
}
