import {createHash} from 'node:crypto';
import {resolve,relative,isAbsolute} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {createDocumentComparison,verifyDocumentComparison} from './document-comparison.mjs';
import {openArtifactLedger} from './artifact-ledger.mjs';
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const file=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(v);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const eventKey=id=>hash(['eternyx-comparison-report-v1',id]);
const serialize=r=>JSON.stringify(r)+'\n';
const inside=(a,b)=>{const rel=relative(b,a);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'));};
export function verifyComparisonReport(report,scope){
 try{
  return exact(report,['schema','eventId','outputFile','comparisonManifest','comparisonResult'])&&report.schema==='eternyx-comparison-report-v1'&&label(report.eventId)&&file(report.outputFile)&&verifyDocumentComparison(report.comparisonManifest,report.comparisonResult,scope);
 }catch{return false;}
}
// A publication can only be prepared from an actual completed comparison in
// this instance. Historical mathematical consistency is not proof of origin.
export function openComparisonReports(path,{mode='locked',sourceRoot,outputRoot,scope,sourceFiles=[],outputFiles=[],clock=Date.now,timeoutMs=5000}={}){
 if(mode!=='local-rehearsal')deny('COMPARISON_REPORT_LOCKED');
 if(typeof path!=='string'||!path||typeof sourceRoot!=='string'||!sourceRoot||typeof outputRoot!=='string'||!outputRoot||!exact(scope,['actor','tenant'])||!label(scope.actor)||!label(scope.tenant)||!Array.isArray(outputFiles)||outputFiles.length<1||!Array.from(outputFiles).every(file))deny('COMPARISON_REPORT_INVALID_CONFIG');
 const src=resolve(sourceRoot),out=resolve(outputRoot),db=resolve(path);
 if(inside(src,out)||inside(out,src)||inside(db,src)||inside(db,out))deny('COMPARISON_REPORT_ROOT_OVERLAP');
 const owner={actor:scope.actor,tenant:scope.tenant};
 const comparison=createDocumentComparison({mode,root:src,scope:owner,allowedFiles:sourceFiles,clock,timeoutMs});
 let ledger;
 try{ledger=openArtifactLedger(db,{mode,root:out,scope:owner,allowedFiles:outputFiles,clock});}
 catch(e){comparison.close();throw e;}
 const prepared=new Map();let closed=false;
 function check(c){if(closed)deny('COMPARISON_REPORT_CLOSED');if(!equal(c,owner))deny('COMPARISON_REPORT_SCOPE_DENIED');}
 function inspect(id){
  const record=ledger.inspect(id);let report;
  try{report=JSON.parse(record.manifest.content);}catch{deny('COMPARISON_REPORT_EVIDENCE_DENIED');}
  if(!verifyComparisonReport(report,owner)||record.manifest.eventId!==eventKey(report.eventId)||record.manifest.file!==report.outputFile||record.manifest.content!==serialize(report))deny('COMPARISON_REPORT_EVIDENCE_DENIED');
  return {record,report};
 }
 function preparePublication(c,q){
  check(c);
  if(!exact(q,['comparisonId','eventId','file'])||!label(q.eventId)||!file(q.file))deny('COMPARISON_REPORT_INVALID_REQUEST');
  const v=comparison.inspect(owner,q.comparisonId);
  if(v.state!=='completed'||!comparison.verify(owner,v.id,v.result))deny('COMPARISON_REPORT_VERIFIED_COMPARISON_REQUIRED');
  const report={schema:'eternyx-comparison-report-v1',eventId:q.eventId,outputFile:q.file,comparisonManifest:v.manifest,comparisonResult:v.result};
  if(!verifyComparisonReport(report,owner))deny('COMPARISON_REPORT_EVIDENCE_DENIED');
  const content=serialize(report);
  if(Buffer.byteLength(content)>65536)deny('COMPARISON_REPORT_SIZE_LIMIT');
  const record=ledger.prepare({eventId:eventKey(q.eventId),file:q.file,content});
  const result=inspect(record.id);
  if(!equal(result.report,report))deny('COMPARISON_REPORT_EVIDENCE_DENIED');
  if(record.state==='awaiting_review')prepared.set(record.id,v.id);
  return result;
 }
 function publish(c,q){
  check(c);if(!exact(q,['id','reviewHash','confirmation']))deny('COMPARISON_REPORT_INVALID_APPROVAL');
  const {record,report}=inspect(q.id);
  if(record.state!=='awaiting_review')deny('COMPARISON_REPORT_PUBLICATION_INACTIVE');
  const id=prepared.get(record.id);if(!id)deny('COMPARISON_REPORT_FRESH_EVIDENCE_REQUIRED');
  const v=comparison.inspect(owner,id);
  if(v.state!=='completed'||!comparison.verify(owner,id,v.result)||!equal(v.manifest,report.comparisonManifest)||!equal(v.result,report.comparisonResult))deny('COMPARISON_REPORT_EVIDENCE_DENIED');
  if(q.reviewHash!==record.reviewHash||q.confirmation!=='APPROVE '+record.reviewHash)deny('COMPARISON_REPORT_APPROVAL_REQUIRED');
  ledger.execute(q);prepared.delete(record.id);return inspect(record.id);
 }
 function cancelPublication(c,id){check(c);inspect(id);ledger.cancel(id);prepared.delete(id);return inspect(id);}
 function close(){if(!closed){comparison.close();ledger.close();prepared.clear();closed=true;}}
 return Object.freeze({
  prepareRead:(c,q)=>{check(c);return comparison.prepareRead(owner,q);},
  read:(c,q)=>{check(c);return comparison.read(owner,q);},
  cancelRead:(c,id)=>{check(c);return comparison.cancelRead(owner,id);},
  prepareComparison:(c,q)=>{check(c);return comparison.prepare(owner,q);},
  runComparison:(c,q)=>{check(c);return comparison.execute(owner,q);},
  cancelComparison:(c,id)=>{check(c);return comparison.cancel(owner,id);},
  inspectComparison:(c,id)=>{check(c);return comparison.inspect(owner,id);},
  preparePublication,publish,cancelPublication,
  inspectPublication:(c,id)=>{check(c);return inspect(id);},
  verifyPublication:(c,id,receipt)=>{check(c);inspect(id);return ledger.verifyReceipt(id,receipt);},
  observe:(c,id,consent)=>{check(c);inspect(id);return ledger.observe(id,consent);},
  revokeOutput:(c,name)=>{check(c);if(!file(name))deny('COMPARISON_REPORT_INVALID_REQUEST');return ledger.revoke(name);},close
 });
}
