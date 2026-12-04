import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createProcessCompute} from './process-compute.mjs';
import {openArtifactLedger} from './artifact-ledger.mjs';
import {validateMission,verifyLocalReceipt} from './core.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const file=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const eventKey=id=>hash(['eternyx-compute-deliverable-v1',id]);
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function validReport(report,scope){
 try{
  if(!exact(report,['schema','eventId','file','processManifest','processResult'])||report.schema!=='eternyx-compute-deliverable-v1'||!label(report.eventId)||!file(report.file))return false;
  const m=report.processManifest,p=report.processResult;
  if(!exact(m,['schema','scope','eventId','task','timeoutMs'])||m.schema!=='eternyx-process-review-v1'||!isDeepStrictEqual(m.scope,scope)||!label(m.eventId)||!Number.isSafeInteger(m.timeoutMs)||m.timeoutMs<1||m.timeoutMs>30000)return false;
  validateMission({objective:'Reviewed local subprocess task',tasks:[m.task]});
  if(!exact(p,['schema','reviewHash','receipt','resultHash'])||p.schema!=='eternyx-process-receipt-v1'||p.reviewHash!==hash(m)||!verifyLocalReceipt(m.task,p.receipt))return false;
  const {resultHash,...body}=p;return resultHash===hash(body);
 }catch{return false;}
}
function reportText(report){return JSON.stringify(report,null,2)+'\n';}
// Two distinct human reviews. Only exact, semantically verified subprocess
// evidence can be proposed to the create-only publication ledger.
export function openComputeDeliverables(path,{mode='locked',root,scope,allowedFiles=[],clock=Date.now,timeoutMs=5000}={}){
 if(mode!=='local-rehearsal')deny('DELIVERABLE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(allowedFiles)||!allowedFiles.length||!allowedFiles.every(file))deny('DELIVERABLE_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant};
 const compute=createProcessCompute({mode,scope:owner,clock,timeoutMs});
 const ledger=openArtifactLedger(path,{mode,root,scope:owner,allowedFiles,clock});
 const prepared=new Map();let closed=false;
 function check(ctx){if(closed)deny('DELIVERABLE_CLOSED');if(!exact(ctx,['actor','tenant'])||!isDeepStrictEqual(ctx,owner))deny('DELIVERABLE_SCOPE_DENIED');}
 function prepareCompute(ctx,req){check(ctx);return compute.prepare(owner,req);}
 async function runCompute(ctx,req){check(ctx);return compute.execute(owner,req);}
 function inspectCompute(ctx,id){check(ctx);return compute.inspect(owner,id);}
 function cancelCompute(ctx,id){check(ctx);return compute.cancel(owner,id);}
 function inspectReport(id){
  const r=ledger.inspect(id),m=r.manifest;
  let report;try{report=JSON.parse(m.content);}catch{deny('DELIVERABLE_EVIDENCE_DENIED');}
  if(!validReport(report,owner)||m.eventId!==eventKey(report.eventId)||m.file!==report.file||m.content!==reportText(report)||m.bytes!==Buffer.byteLength(m.content)||m.sha256!==sha(m.content)||r.reviewHash!==hash(m))deny('DELIVERABLE_EVIDENCE_DENIED');
  return {record:r,report};
 }
 function preparePublication(ctx,req){
  check(ctx);
  if(!exact(req,['computeId','eventId','file'])||!label(req.eventId)||!file(req.file))deny('DELIVERABLE_INVALID_REQUEST');
  const c=compute.inspect(owner,req.computeId);
  if(c.state!=='completed'||!compute.verify(owner,c.id,c.result))deny('DELIVERABLE_COMPUTE_REQUIRED');
  const report={schema:'eternyx-compute-deliverable-v1',eventId:req.eventId,file:req.file,processManifest:c.manifest,processResult:c.result};
  if(!validReport(report,owner))deny('DELIVERABLE_EVIDENCE_DENIED');
  const content=reportText(report);
  const r=ledger.prepare({eventId:eventKey(req.eventId),file:req.file,content});
  const verified=inspectReport(r.id);
  if(!isDeepStrictEqual(verified.report,report))deny('DELIVERABLE_EVIDENCE_DENIED');
  if(r.state==='awaiting_review')prepared.set(r.id,c.id);
  return verified;
 }
 function publish(ctx,req){
  check(ctx);
  if(!exact(req,['id','reviewHash','confirmation']))deny('DELIVERABLE_INVALID_APPROVAL');
  const {record,report}=inspectReport(req.id);
  if(record.state!=='awaiting_review')deny('DELIVERABLE_PUBLICATION_INACTIVE');
  const id=prepared.get(record.id);if(!id)deny('DELIVERABLE_FRESH_COMPUTE_REQUIRED');
  const c=compute.inspect(owner,id);
  if(c.state!=='completed'||!compute.verify(owner,c.id,c.result)||!isDeepStrictEqual(c.manifest,report.processManifest)||!isDeepStrictEqual(c.result,report.processResult))deny('DELIVERABLE_EVIDENCE_DENIED');
  if(req.reviewHash!==record.reviewHash||req.confirmation!==approval(record).confirmation)deny('DELIVERABLE_APPROVAL_REQUIRED');
  const result=ledger.execute(req);
  if(result.state!=='awaiting_review')prepared.delete(record.id);
  return inspectReport(record.id);
 }
 function inspectPublication(ctx,id){check(ctx);return inspectReport(id);}
 function verify(ctx,id,receipt){
  check(ctx);const {record}=inspectReport(id);
  return record.state==='completed'&&ledger.verifyReceipt(id,receipt);
 }
 function observe(ctx,id,consent){check(ctx);inspectReport(id);return ledger.observe(id,consent);}
 function cancelPublication(ctx,id){check(ctx);inspectReport(id);ledger.cancel(id);prepared.delete(id);return inspectReport(id);}
 function revoke(ctx,name){check(ctx);if(!file(name))deny('DELIVERABLE_INVALID_REQUEST');return ledger.revoke(name);}
 function close(){if(!closed){if(compute.status(owner).active)deny('DELIVERABLE_COMPUTE_BUSY');ledger.close();prepared.clear();closed=true;}}
 return Object.freeze({prepareCompute,runCompute,inspectCompute,cancelCompute,preparePublication,publish,inspectPublication,verify,observe,cancelPublication,revoke,close});
}
