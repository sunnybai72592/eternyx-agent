import {createHash} from 'node:crypto';
import {constants,openSync,closeSync,writeFileSync,fsyncSync,linkSync,unlinkSync,mkdtempSync,rmdirSync,lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,dirname,basename,join,resolve} from 'node:path';
import {createFileAnalysis,verifyFileAnalysis} from './file-analysis-workforce.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';

export const fileOperatorScope=Object.freeze({actor:'operator',tenant:'file-analysis'});
const fail=code=>{throw Error(code);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const filename=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const operations=['text-profile','literal-search','integer-summary','column-totals'];
const pathOK=p=>typeof p==='string'&&isAbsolute(p)&&resolve(p)===p&&!p.includes('\0');
const validRequest=q=>exact(q,['eventId','sources'])&&label(q.eventId)&&Array.isArray(q.sources)&&q.sources.length>=1&&q.sources.length<=3&&q.sources.every(s=>
 exact(s,['file','operation','query'])&&filename(s.file)&&operations.includes(s.operation)&&(s.operation==='literal-search'?typeof s.query==='string'&&s.query.length>=1&&s.query.length<=256&&s.query.isWellFormed()&&!s.query.includes('\0'):s.query===null))&&new Set(q.sources.map(s=>s.file)).size===q.sources.length;

export function verifyFileAnalysisRecord(record,expectedHash){
 if(!exact(record,['state','manifest','reviewHash','result'])||record.state!=='completed'||!hex(expectedHash)||record.reviewHash!==expectedHash||
 !verifyFileAnalysis(record.manifest,record.result,fileOperatorScope,expectedHash))fail('INVALID_FILE_ANALYSIS_RECORD');
 return {schema:'eternyx-file-analysis-summary-v1',eventId:record.manifest.sourceReview.request.eventId,reviewHash:expectedHash,resultHash:record.result.resultHash,
  sourceCount:record.result.sourceReceipts.length,taskCount:record.result.dataflowResult.tasks.length,
  metrics:record.result.dataflowResult.tasks.map(t=>({id:t.id,tool:t.task.tool,output:t.receipt.output})),
  consistent:true,authenticityVerified:false,executionProven:false,currentFreshnessVerified:false};
}

function destinationPath(path){
 if(typeof process.getuid!=='function'||!pathOK(path)||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(basename(path)))fail('INVALID_DESTINATION');
 const dir=dirname(path),s=lstatSync(dir);
 if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0||realpathSync(dir)!==dir)fail('PRIVATE_DESTINATION_REQUIRED');
 return path;
}
// Trusted private POSIX directory; this is not a hostile-writer sandbox.
export function prepareFileAnalysisExport(record,expectedHash,destination){
 destinationPath(destination);
 const summary=verifyFileAnalysisRecord(record,expectedHash);
 const content=JSON.stringify(record),bytes=Buffer.byteLength(content);
 if(bytes>2*1024*1024)fail('FILE_ANALYSIS_EXPORT_LIMIT');
 verifyFileAnalysisRecord(JSON.parse(content),expectedHash);
 const manifest={schema:'eternyx-file-analysis-export-v1',destination,reviewHash:expectedHash,resultHash:summary.resultHash,bytes,sha256:sha(content)};
 return {manifest,exportHash:hash(manifest)};
}
export function publishFileAnalysis({record,expectedHash,destination,exportHash,confirmation}){
 const prepared=prepareFileAnalysisExport(record,expectedHash,destination);
 if(exportHash!==prepared.exportHash||confirmation!=='EXPORT '+prepared.exportHash)fail('EXACT_EXPORT_REQUIRED');
 const content=JSON.stringify(record);
 const dir=mkdtempSync(join(dirname(destination),'.eternyx-analysis-')),temp=join(dir,'receipt');
 let fd;
 try{
  fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  writeFileSync(fd,content,'utf8');fsyncSync(fd);closeSync(fd);fd=undefined;
  // Revalidate private parent and publish without replacement.
  destinationPath(destination);linkSync(temp,destination);
  return {exported:true,bytes:prepared.manifest.bytes,sha256:prepared.manifest.sha256,reviewHash:expectedHash};
 }finally{
  if(fd!==undefined)closeSync(fd);
  try{unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}
  rmdirSync(dir);
 }
}

export async function runFileAnalysisOperator({mode='locked',root,request,destination,review,clock=Date.now}={}){
 if(mode!=='local-rehearsal'||typeof review!=='function')fail('FILE_OPERATOR_LOCKED');
 if(!pathOK(root)||!validRequest(request))fail('INVALID_FILE_OPERATOR_REQUEST');
 const q=structuredClone(request);
 if(destination!==undefined)destinationPath(destination);
 const intake={schema:'eternyx-file-analysis-intake-v1',root,request:q,metadataReadsBytes:true};
 const intakeCommand='INSPECT '+hash(intake);
 if(await review('intake',terminalJson(intake),intakeCommand)!==intakeCommand)return {state:'cancelled',summary:null,export:null};
 const engine=createFileAnalysis({mode,root,scope:fileOperatorScope,allowedFiles:q.sources.map(s=>s.file),clock});
 try{
  const source=engine.prepare(fileOperatorScope,q);
  const readCommand='READ '+source.reviewHash;
  if(await review('source',terminalJson(source.manifest),readCommand)!==readCommand){engine.cancel(fileOperatorScope);return {state:'cancelled',summary:null,export:null};}
  const prepared=engine.approveSources(fileOperatorScope,{reviewHash:source.reviewHash,confirmation:readCommand});
  const executeCommand='APPROVE '+prepared.reviewHash;
  if(await review('execution',terminalJson(prepared.manifest),executeCommand)!==executeCommand){engine.cancel(fileOperatorScope);return {state:'cancelled',summary:null,export:null};}
  const done=await engine.execute(fileOperatorScope,{reviewHash:prepared.reviewHash,confirmation:executeCommand});
  if(done.state!=='completed')return {state:done.state,summary:null,export:null};
  const summary=verifyFileAnalysisRecord(done,prepared.reviewHash);
  let publication=null;
  if(destination!==undefined){
   const p=prepareFileAnalysisExport(done,prepared.reviewHash,destination),command='EXPORT '+p.exportHash;
   if(await review('export',terminalJson(p.manifest),command)===command)
    publication=publishFileAnalysis({record:done,expectedHash:prepared.reviewHash,destination,exportHash:p.exportHash,confirmation:command});
  }
  return {state:'completed',summary,export:publication};
 }finally{engine.close();}
}
