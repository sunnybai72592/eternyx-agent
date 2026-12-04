import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {openComparisonReports} from './comparison-reports.mjs';
const deny=c=>{throw Error(c);};
const scope=Object.freeze({actor:'local-operator',tenant:'local'});
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const name=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v)&&!v.endsWith('.');
const output=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(v);
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const event=(mission,stage,resource)=>createHash('sha256').update(JSON.stringify(['comparison-console-v1',mission,stage,resource])).digest('hex');
const usage='Usage: node src/comparison-report-cli.mjs run <ledger> <source-dir> <output-dir> <report.json> <event> <query> <source1> <source2> [source3] [source4]; inspect|observe <ledger> <source-dir> <output-dir> <report.json> <record-id> <source1> <source2> [source3] [source4]';
export function parseComparisonConsoleArgs(argv){
 if(!Array.isArray(argv)||!Array.from(argv).every(x=>typeof x==='string'&&x.length>0&&x.length<=4096&&x.isWellFormed()&&!x.includes('\0')))deny(usage);
 const [command,db,sourceRoot,outputRoot,outputFile,target,...rest]=argv;
 if(!['run','inspect','observe'].includes(command)||!db||!sourceRoot||!outputRoot||!output(outputFile))deny(usage);
 const query=command==='run'?rest[0]:null,files=command==='run'?rest.slice(1):rest;
 if(files.length<2||files.length>4||!files.every(name)||new Set(files).size!==files.length)deny(usage);
 if(command==='run'?(!label(target)||typeof query!=='string'||query.length<1||query.length>128):!id(target))deny(usage);
 return {command,db,sourceRoot,outputRoot,outputFile,target,query,files:[...files].sort()};
}
// JSON already escapes C0 controls. Escape C1, DEL, format/bidi and Unicode
// line/paragraph separators as well; never render source bytes as terminal code.
export function safeConsoleJSON(value){
 return JSON.stringify(value,null,2).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu,c=>c.split('').map(x=>'\\u'+x.charCodeAt(0).toString(16).padStart(4,'0')).join(''));
}
function summary(p){
 const {record,report}=p;
 return {id:record.id,state:record.state,error:record.error,reviewHash:record.reviewHash,outputFile:report.outputFile,bytes:record.manifest.bytes,sha256:record.manifest.sha256,sourceHashes:report.comparisonManifest.sources.map(s=>({file:s.manifest.file,sha256:s.manifest.sha256})),comparison:report.comparisonResult.comparison,publicationReceipt:record.result};
}
// Trusted local operator interface, not a hosted identity or delegated
// approval API. The executable entry point requires a TTY for mutation.
export async function runComparisonConsole(argv,{write,ask}={}){
 const c=parseComparisonConsoleArgs(argv);
 if(typeof write!=='function'||(c.command==='run'&&typeof ask!=='function'))deny('CONSOLE_IO_REQUIRED');
 // Inspection must not create a new database because of a mistyped path.
 if(c.command!=='run'){try{if(!lstatSync(c.db).isFile())deny('CONSOLE_LEDGER_REQUIRED');}catch{deny('CONSOLE_LEDGER_REQUIRED');}}
 const h=openComparisonReports(c.db,{mode:'local-rehearsal',sourceRoot:c.sourceRoot,outputRoot:c.outputRoot,scope,sourceFiles:c.files,outputFiles:[c.outputFile]});
 const emit=(stage,value)=>write(safeConsoleJSON({stage,...value}));
 const confirm=async(stage,record,cancel)=>{
  emit(stage,{review:record});
  const expected='APPROVE '+record.reviewHash;
  const answer=await ask('Review the '+stage+' above. Type '+expected+' or anything else to cancel: ');
  if(answer!==expected){cancel();emit(stage,{state:'cancelled',id:record.id});return null;}
  return {id:record.id,reviewHash:record.reviewHash,confirmation:answer};
 };
 try{
  if(c.command!=='run'){
   const p=h.inspectPublication(scope,c.target);
   if(c.command==='observe'){
    const observation=h.observe(scope,c.target,'OBSERVE_WITHOUT_RETRY');
    emit('observation',{...summary(p),observation});return {state:p.record.state,id:p.record.id};
   }
   const receiptVerified=p.record.state==='completed'&&h.verifyPublication(scope,p.record.id,p.record.result);
   emit('history',{...summary(p),receiptVerified});
   return {state:p.record.state,id:p.record.id};
  }
  const ids=[];
  for(const file of c.files){
   const r=h.prepareRead(scope,{eventId:event(c.target,'read',file),file});
   const a=await confirm('source-read',r,()=>h.cancelRead(scope,r.id));
   if(!a)return {state:'cancelled'};
   const read=h.read(scope,a);
   emit('source-read-result',{id:read.id,state:read.state,error:read.error,file,sha256:read.manifest.sha256});
   if(read.state!=='completed')return {state:read.state};
   ids.push(read.id);
  }
  const r=h.prepareComparison(scope,{eventId:event(c.target,'compare',c.outputFile),readIds:ids,query:c.query});
  const a=await confirm('comparison',r,()=>h.cancelComparison(scope,r.id));
  if(!a)return {state:'cancelled'};
  const done=await h.runComparison(scope,a);
  if(done.state!=='completed'){emit('comparison-result',{state:done.state,error:done.error});return {state:done.state};}
  emit('comparison-result',{state:done.state,comparison:done.result.comparison});
  const p=h.preparePublication(scope,{comparisonId:done.id,eventId:event(c.target,'publication',c.outputFile),file:c.outputFile});
  if(p.record.state!=='awaiting_review'){
   emit('existing-publication',summary(p));return {state:p.record.state,id:p.record.id};
  }
  const publish=await confirm('publication',p.record,()=>h.cancelPublication(scope,p.record.id));
  if(!publish)return {state:'cancelled',id:p.record.id};
  const result=h.publish(scope,publish);
  if(result.record.state==='completed'&&!h.verifyPublication(scope,result.record.id,result.record.result))deny('CONSOLE_VERIFICATION_FAILED');
  emit('publication-result',summary(result));return {state:result.record.state,id:result.record.id};
 }finally{h.close();}
}
