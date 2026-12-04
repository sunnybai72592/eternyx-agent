import {createHash} from 'node:crypto';
import {resolve,sep} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {createLocalFileRuntime} from './local-file-runtime.mjs';
import {createProcessCompute} from './process-compute.mjs';
import {openArtifactLedger} from './artifact-ledger.mjs';
import {verifyLocalReceipt,validateMission} from './core.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const file=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(v);
const inputName=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const event=(kind,id)=>hash(['document-mission-v1',kind,id]);
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const serialized=r=>JSON.stringify(r,null,2)+'\n';
function taskFor(content,analysis){
 if(exact(analysis,['kind'])&&analysis.kind==='statistics')return {id:'analysis',tool:'text.stats',input:{text:content}};
 if(exact(analysis,['kind','query'])&&analysis.kind==='literal-count'&&typeof analysis.query==='string'&&analysis.query.length>=1&&analysis.query.length<=256&&analysis.query.isWellFormed())return {id:'analysis',tool:'text.find',input:{text:content,query:analysis.query}};
 deny('DOCUMENT_ANALYSIS_DENIED');
}
function sourceValid(m,p,scope){
 if(!exact(m,['schema','scope','eventId','file','operation','bytes','sha256'])||m.schema!=='eternyx-file-review-v1'||!equal(m.scope,scope)||!label(m.eventId)||!inputName(m.file)||m.operation!=='read-utf8')return false;
 if(!exact(p,['schema','reviewHash','content','bytes','sha256','readOnly','networkUsed','resultHash'])||typeof p.content!=='string'||p.content.length>8192||!p.content.isWellFormed()||p.content.includes('\0'))return false;
 const bytes=Buffer.byteLength(p.content),digest=sha(p.content);
 const body={schema:'eternyx-file-receipt-v1',reviewHash:hash(m),content:p.content,bytes,sha256:digest,readOnly:true,networkUsed:false};
 return bytes<=8192&&m.bytes===bytes&&m.sha256===digest&&equal(p,{...body,resultHash:hash(body)});
}
export function verifyDocumentReport(r,scope){
 try{
  if(!exact(r,['schema','eventId','outputFile','sourceManifest','sourceReceipt','analysis','computeManifest','computeReceipt'])||r.schema!=='eternyx-document-report-v1'||!label(r.eventId)||!file(r.outputFile)||!sourceValid(r.sourceManifest,r.sourceReceipt,scope))return false;
  const m=r.computeManifest,p=r.computeReceipt,task=taskFor(r.sourceReceipt.content,r.analysis);
  if(!exact(m,['schema','scope','eventId','task','timeoutMs'])||m.schema!=='eternyx-process-review-v1'||!equal(m.scope,scope)||!label(m.eventId)||!equal(m.task,task)||!Number.isSafeInteger(m.timeoutMs)||m.timeoutMs<1||m.timeoutMs>30000)return false;
  validateMission({objective:'Reviewed local subprocess task',tasks:[task]});
  if(!exact(p,['schema','reviewHash','receipt','resultHash'])||p.schema!=='eternyx-process-receipt-v1'||p.reviewHash!==hash(m)||!verifyLocalReceipt(task,p.receipt))return false;
  const {resultHash,...body}=p;return resultHash===hash(body);
 }catch{return false;}
}
export function openDocumentMission(path,{mode='locked',sourceRoot,outputRoot,scope,sourceFiles=[],outputFiles=[],clock=Date.now,timeoutMs=5000}={}){
 if(mode!=='local-rehearsal')deny('DOCUMENT_MISSION_LOCKED');
 if(typeof sourceRoot!=='string'||typeof outputRoot!=='string'||typeof path!=='string'||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(outputFiles)||!outputFiles.length||!outputFiles.every(file))deny('DOCUMENT_CONFIG_DENIED');
 const src=resolve(sourceRoot),out=resolve(outputRoot),db=resolve(path);
 const inside=(a,b)=>a===b||a.startsWith(b+sep);
 if(inside(src,out)||inside(out,src)||inside(db,src))deny('DOCUMENT_ROOT_OVERLAP');
 const owner={actor:scope.actor,tenant:scope.tenant};
 const reader=createLocalFileRuntime({mode,root:src,scope:owner,allowedFiles:sourceFiles,maxBytes:8192,clock});
 const compute=createProcessCompute({mode,scope:owner,clock,timeoutMs});
 const ledger=openArtifactLedger(path,{mode,root:out,scope:owner,allowedFiles:outputFiles,clock});
 const links=new Map(),publications=new Map();let closed=false;
 function check(c){if(closed)deny('DOCUMENT_CLOSED');if(!equal(c,owner))deny('DOCUMENT_SCOPE_DENIED');}
 function prepareRead(c,q){check(c);return reader.prepare(q);}
 function read(c,q){check(c);return reader.execute(q);}
 function prepareAnalysis(c,q){
  check(c);if(!exact(q,['readId','eventId','analysis'])||!label(q.eventId))deny('DOCUMENT_REQUEST_DENIED');
  const v=reader.inspect(q.readId);
  if(v.state!=='completed'||!reader.verifyReceipt(v.id,v.result)||!sourceValid(v.manifest,v.result,owner))deny('DOCUMENT_SOURCE_REQUIRED');
  const analysis=structuredClone(q.analysis),task=taskFor(v.result.content,analysis);
  const binding=hash([v.manifest,v.result,analysis,q.eventId]);
  const a=compute.prepare(owner,{eventId:event('analysis',binding),task});
  links.set(a.id,{readId:v.id,analysis});return a;
 }
 async function analyze(c,q){check(c);if(!links.has(q?.id))deny('DOCUMENT_ANALYSIS_REQUIRED');return compute.execute(owner,q);}
 function inspection(id){
  const record=ledger.inspect(id);let report;
  try{report=JSON.parse(record.manifest.content);}catch{deny('DOCUMENT_EVIDENCE_DENIED');}
  if(!verifyDocumentReport(report,owner)||record.manifest.eventId!==event('publication',report.eventId)||record.manifest.file!==report.outputFile||record.manifest.content!==serialized(report))deny('DOCUMENT_EVIDENCE_DENIED');
  return {record,report};
 }
 function preparePublication(c,q){
  check(c);if(!exact(q,['analysisId','eventId','file'])||!label(q.eventId)||!file(q.file))deny('DOCUMENT_REQUEST_DENIED');
  const link=links.get(q.analysisId);if(!link)deny('DOCUMENT_ANALYSIS_REQUIRED');
  const a=compute.inspect(owner,q.analysisId),v=reader.inspect(link.readId);
  if(a.state!=='completed'||!compute.verify(owner,a.id,a.result)||v.state!=='completed'||!reader.verifyReceipt(v.id,v.result))deny('DOCUMENT_EVIDENCE_REQUIRED');
  const report={schema:'eternyx-document-report-v1',eventId:q.eventId,outputFile:q.file,sourceManifest:v.manifest,sourceReceipt:v.result,analysis:link.analysis,computeManifest:a.manifest,computeReceipt:a.result};
  if(!verifyDocumentReport(report,owner))deny('DOCUMENT_EVIDENCE_DENIED');
  const r=ledger.prepare({eventId:event('publication',q.eventId),file:q.file,content:serialized(report)});
  const result=inspection(r.id);if(!equal(result.report,report))deny('DOCUMENT_EVIDENCE_DENIED');
  if(r.state==='awaiting_review')publications.set(r.id,hash(report));return result;
 }
 function publish(c,q){
  check(c);if(!exact(q,['id','reviewHash','confirmation']))deny('DOCUMENT_APPROVAL_DENIED');
  const {record,report}=inspection(q.id);
  if(record.state!=='awaiting_review')deny('DOCUMENT_PUBLICATION_INACTIVE');
  if(publications.get(record.id)!==hash(report))deny('DOCUMENT_FRESH_EVIDENCE_REQUIRED');
  if(q.reviewHash!==record.reviewHash||q.confirmation!==approval(record).confirmation)deny('DOCUMENT_APPROVAL_DENIED');
  ledger.execute(q);publications.delete(record.id);return inspection(record.id);
 }
 function cancel(c,stage,id){check(c);if(stage==='read')return reader.cancel(id);if(stage==='analysis')return compute.cancel(owner,id);if(stage==='publication'){inspection(id);ledger.cancel(id);publications.delete(id);return inspection(id);}deny('DOCUMENT_STAGE_DENIED');}
 function close(){if(!closed){if(compute.status(owner).active)deny('DOCUMENT_BUSY');reader.close();ledger.close();links.clear();publications.clear();closed=true;}}
 return Object.freeze({prepareRead,read,prepareAnalysis,analyze,preparePublication,publish,cancel,inspectPublication:(c,id)=>{check(c);return inspection(id);},verifyPublication:(c,id,receipt)=>{check(c);inspection(id);return ledger.verifyReceipt(id,receipt);},observe:(c,id,consent)=>{check(c);inspection(id);return ledger.observe(id,consent);},close});
}
