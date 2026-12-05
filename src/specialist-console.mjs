import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {openSync,closeSync,fstatSync,lstatSync,readSync,realpathSync,constants} from 'node:fs';
import {isAbsolute,dirname,basename,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openMemoryStore} from './memory.mjs';
import {createSpecialistPortfolio,specialistCatalog} from './specialist-portfolio.mjs';
import {openDurableSpecialistMissions,verifyDurableSpecialistResult,SPECIALIST_RETENTION_CONSENT} from './durable-knowledge-missions.mjs';
import {openSpecialistDeliverables} from './adaptive-deliverables.mjs';
import {terminalJson} from './native-dataflow-operator.mjs';
const scope=Object.freeze({actor:'local-operator',tenant:'local'});
export const specialistOperatorScope=scope;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,24}$/.test(v);
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const states=['awaiting_review','running','completed','failed','invalidated','cancelled','expired','interrupted'];
const summary=r=>({eventId:r.eventId,state:r.state,reviewHash:r.reviewHash,expiresAt:r.manifest.expiresAt,allocation:r.manifest.mission.decision.best,resultHash:r.result?.resultHash??null});
export function verifySpecialistOperatorRecord(r){
 if(!exact(r,['eventId','manifest','reviewHash','state','result'])||r.state!=='completed'||!label(r.eventId)||r.manifest?.eventId!==r.eventId||
 !same(r.manifest.scope,scope)||!Number.isSafeInteger(r.manifest.createdAt)||r.manifest.createdAt<0||r.manifest.expiresAt!==r.manifest.createdAt+300000||
 (!exact(r.manifest,['schema','scope','eventId','requestHash','createdAt','expiresAt','mission'])||! /^[a-f0-9]{64}$/.test(r.manifest.requestHash)||!Number.isSafeInteger(r.manifest.expiresAt))||hash(r.manifest)!==r.reviewHash||!verifyDurableSpecialistResult(r.manifest,r.result))deny('SPECIALIST_OPERATOR_RECORD_DENIED');
 return {...summary(r),consistent:true,assurance:'internal-consistency-only',authenticityVerified:false,executionProven:false};
}
export function verifySpecialistReport(report){
 if(!exact(report,['schema','eventId','file','missionManifest','missionResult','historicalSnapshot','sourceAuthenticityVerified'])||report.schema!=='eternyx-specialist-deliverable-v1'||
 typeof report.eventId!=='string'||! /^[A-Za-z0-9_-]{1,64}$/.test(report.eventId)||report.file!=='report.json'||report.historicalSnapshot!==true||report.sourceAuthenticityVerified!==false||
 Buffer.byteLength(JSON.stringify(report)+'\n')>65536)deny('SPECIALIST_OPERATOR_REPORT_DENIED');
 const m=report.missionManifest,r=report.missionResult;
 if(!m||!r)deny('SPECIALIST_OPERATOR_REPORT_DENIED');
 const verified=verifySpecialistOperatorRecord({eventId:m?.eventId,manifest:m,reviewHash:hash(m),state:'completed',result:r});
 return {schema:'eternyx-specialist-report-verification-v1',publicationEventId:report.eventId,missionEventId:verified.eventId,resultHash:verified.resultHash,
  consistent:true,historicalSnapshot:true,canonicalContentHash:createHash('sha256').update(JSON.stringify(report)+'\n').digest('hex'),publicationProven:false,sourceAuthenticityVerified:false,executionAuthorized:false};
}
function comparePortfolios(store,a,b){
 const x=store.inspect(a),y=store.inspect(b);
 if(x.state!=='completed'||y.state!=='completed')deny('SPECIALIST_OPERATOR_COMPLETED_REQUIRED');
 verifySpecialistOperatorRecord(x);verifySpecialistOperatorRecord(y);
 const first=x.manifest.mission,second=y.manifest.mission,old=first.decision.best,next=second.decision.best;
 const candidates=new Map(first.candidates.map(c=>[c.id,c]));
 const sourceMap=m=>new Map(m.candidates.flatMap(c=>c.knowledge.sources.map(s=>[s.id,s])));
 const before=sourceMap(first),after=sourceMap(second);
 return {schema:'eternyx-specialist-comparison-v1',baseline:summary(x),candidate:summary(y),
  baselineEvidence:store.assess(a).currentEvidence,candidateEvidence:store.assess(b).currentEvidence,
  samePolicy:same(first.policy,second.policy),sameCandidateConstraints:same(first.conflicts,second.conflicts)&&same(first.candidates.map(({knowledge,...v})=>v),second.candidates.map(({knowledge,...v})=>v)),
  addedSelections:next.selected.filter(id=>!old.selected.includes(id)),removedSelections:old.selected.filter(id=>!next.selected.includes(id)),
  changedCandidates:second.candidates.filter(c=>!same(candidates.get(c.id),c)).map(c=>c.id),
  removedCandidates:first.candidates.filter(c=>!second.candidates.some(n=>n.id===c.id)).map(c=>c.id),
  changedSources:[...after].filter(([id,s])=>!same(before.get(id),s)).map(([id,s])=>({id,revision:s.revision})),
  removedSources:[...before.keys()].filter(id=>!after.has(id)),
  allocationDelta:{cost:next.cost-old.cost,value:next.value-old.value,tasks:next.tasks-old.tasks,usage:Object.fromEntries(Object.keys(old.usage).map(id=>[id,next.usage[id]-old.usage[id]]))},
  improvementEstablished:false,executionAuthorized:false};
}
function outside(path){
 const rel=relative(root,path);if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))deny('SPECIALIST_OPERATOR_REPOSITORY_PATH');
}
function privateDir(path){
 if(typeof process.getuid!=='function')deny('SPECIALIST_OPERATOR_PLATFORM');
 const st=lstatSync(path);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0||realpathSync(path)!==path)deny('SPECIALIST_OPERATOR_PRIVATE_DIRECTORY');
}
function privatePath(value,existing){
 if(typeof value!=='string'||!isAbsolute(value)||value.includes('\0'))deny('SPECIALIST_OPERATOR_PATH');
 const parent=realpathSync(dirname(value)),path=join(parent,basename(value));outside(path);privateDir(parent);
 let stat=null;try{stat=lstatSync(path);if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077)!==0)deny('SPECIALIST_OPERATOR_PRIVATE_FILE');}
 catch(e){if(e.code!=='ENOENT'||existing)throw e;}
 return {path,stat};
}
function distinct(a,b){if(a.path===b.path||(a.stat&&b.stat&&a.stat.dev===b.stat.dev&&a.stat.ino===b.stat.ino))deny('SPECIALIST_OPERATOR_DISTINCT_FILES');}
function readJson(path,limit){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const st=fstatSync(fd);if(!st.isFile()||st.size>limit)deny('SPECIALIST_OPERATOR_INPUT_LIMIT');
  const bytes=Buffer.alloc(limit+1);let used=0;
  while(used<bytes.length){const n=readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
  if(used>limit)deny('SPECIALIST_OPERATOR_INPUT_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
 }finally{closeSync(fd);}
}
export function parseSpecialistArgs(args){
 const [mode,action,...rest]=args;
 if(mode!=='--local-rehearsal')deny('SPECIALIST_OPERATOR_LOCKED');
 if(action==='catalog'&&rest.length===0)return {action,interactive:false};
 if(['verify','verify-report'].includes(action)&&rest.length===1)return {action,input:rest[0],interactive:false};
 const [memory,missions,arg,...tail]=rest;
 const count={preview:0,prepare:0,list:0,status:0,inspect:0,review:0,assess:0,execute:0,cancel:0,recover:0,export:0,compare:1,publish:3,'inspect-report':2,'observe-report':2,'cancel-report':2};
 if(!Object.hasOwn(count,action)||!memory||!missions||tail.length!==count[action])deny('SPECIALIST_OPERATOR_USAGE');
 if(['list','status'].includes(action)){if(arg!==undefined&&!(action==='list'&&states.includes(arg)))deny('SPECIALIST_OPERATOR_USAGE');}
 else if(['preview','prepare'].includes(action)){if(!arg)deny('SPECIALIST_OPERATOR_USAGE');}
 else if(['inspect-report','observe-report','cancel-report'].includes(action)?!uuid(arg):!label(arg))deny('SPECIALIST_OPERATOR_USAGE');
 if(action==='compare'&&(!label(tail[0])||arg===tail[0]))deny('SPECIALIST_OPERATOR_USAGE');
 if(['inspect-report','observe-report','cancel-report'].includes(action)&&(!tail[0]||!tail[1]))deny('SPECIALIST_OPERATOR_USAGE');
 if(action==='publish'&&(!tail[0]||!tail[1]||!label(tail[2])))deny('SPECIALIST_OPERATOR_USAGE');
 return {action,memory,missions,arg,tail,interactive:['prepare','execute','cancel','recover','publish','observe-report','cancel-report'].includes(action)};
}
export async function runSpecialistConsole(args,{write,ask}={}){
 const c=parseSpecialistArgs(args);
 if(typeof write!=='function'||c.interactive&&typeof ask!=='function')deny('SPECIALIST_OPERATOR_INTERACTIVE_REQUIRED');
 const emit=v=>{write(terminalJson(v));return v;};
 if(c.action==='catalog')return emit({specialists:specialistCatalog(),executionAuthorized:false});
 if(c.action==='verify')return emit(verifySpecialistOperatorRecord(readJson(c.input,524288)));
 if(c.action==='verify-report')return emit(verifySpecialistReport(readJson(c.input,65536)));
 const memFile=privatePath(c.memory,true),missionFile=privatePath(c.missions,!['preview','prepare'].includes(c.action));
 distinct(memFile,missionFile);
 const memory=openMemoryStore(memFile.path);let store=null,delivery=null,preview=null;
 try{
  if(['preview','prepare'].includes(c.action)){
   const request=readJson(c.arg,65536);
   preview=createSpecialistPortfolio({mode:'offline-review',memoryStore:memory,scope});
   const p=preview.prepare(request);
   if(c.action==='preview'||p.state!=='awaiting_review')return emit({stage:'preview',manifest:p.manifest,reviewHash:p.reviewHash,state:p.state,retained:false,executionAuthorized:false});
   const retentionHash=hash({manifest:p.manifest,retentionConsent:SPECIALIST_RETENTION_CONSENT});
   emit({stage:'retention-review',manifest:p.manifest,retentionHash,plaintext:true,retainsAfterSourceDeletion:true,executionAuthorized:false});
   if(await ask('RETAIN '+retentionHash)!=='RETAIN '+retentionHash)return emit({state:'declined',retained:false});
   // Durable compile and comparison occur within the admission transaction.
   const current=privatePath(missionFile.path,false);
   distinct(memFile,current);
   if(!current.stat){const fd=openSync(current.path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|(constants.O_NOFOLLOW??0),0o600);closeSync(fd);}
   privatePath(current.path,true);
   store=openDurableSpecialistMissions(current.path,{mode:'offline-review',memoryStore:memory,scope});
   const r=store.prepare({...request,retentionConsent:SPECIALIST_RETENTION_CONSENT},p.reviewHash);
   return emit(summary(r));
  }
  if(['publish','inspect-report','observe-report','cancel-report'].includes(c.action)){
   const [ledgerPath,outputDir,eventId]=c.tail;
   const ledger=privatePath(ledgerPath,c.action!=='publish');distinct(ledger,memFile);distinct(ledger,missionFile);
   if(!isAbsolute(outputDir))deny('SPECIALIST_OPERATOR_PATH');
   const out=realpathSync(outputDir);outside(out);privateDir(out);
   if([memFile.path,missionFile.path,ledger.path].some(p=>p.startsWith(out+sep)))deny('SPECIALIST_OPERATOR_OUTPUT_DATABASE');
   delivery=openSpecialistDeliverables(ledger.path,{mode:'local-rehearsal',scope,memoryStore:memory,missionPath:missionFile.path,root:out,allowedFiles:['report.json']});
   if(c.action!=='publish'){
    const v=delivery.inspectPublication(scope,c.arg),r=v.record;
    const info={publicationId:r.id,state:r.state,reviewHash:r.reviewHash,missionEventId:v.report.missionManifest.eventId,resultHash:r.result?.resultHash??null,
     receiptConsistent:r.state==='completed'&&delivery.verifyPublication(scope,r.id,r.result),currentBytesVerified:false,publicationProven:false};
    if(c.action==='inspect-report')return emit(info);
    const cancel=c.action==='cancel-report';
    if(cancel&&r.state!=='awaiting_review')deny('SPECIALIST_OPERATOR_INACTIVE');
    if(!cancel&&!['claimed','uncertain','completed','failed'].includes(r.state))deny('SPECIALIST_OPERATOR_INACTIVE');
    const command=(cancel?'CANCEL':'OBSERVE')+' '+r.reviewHash;
    emit({stage:c.action+'-review',record:r,readOnlyObservation:!cancel});
    if(await ask(command)!==command)return emit({state:'declined',publicationId:r.id});
    if(cancel){const d=delivery.cancelPublication(scope,r.id);return emit({publicationId:r.id,state:d.record.state});}
    return emit({state:r.state,publicationId:r.id,observation:delivery.observe(scope,r.id,'OBSERVE_WITHOUT_RETRY')});
   }
   const v=delivery.preparePublication(scope,{missionEventId:c.arg,eventId,file:'report.json'});
   if(v.record.state!=='awaiting_review')return emit({state:v.record.state,publicationId:v.record.id,result:v.record.result});
   emit({stage:'publication-review',record:v.record,historicalOnly:true});
   const command='APPROVE '+v.record.reviewHash;
   if(await ask(command)!==command)return emit({state:'declined',publicationId:v.record.id});
   const d=delivery.publish(scope,{id:v.record.id,reviewHash:v.record.reviewHash,confirmation:command});
   return emit({state:d.record.state,publicationId:d.record.id,result:d.record.result});
  }
  store=openDurableSpecialistMissions(missionFile.path,{mode:'offline-review',memoryStore:memory,scope});
  if(c.action==='list')return emit({records:store.list().filter(r=>!c.arg||r.state===c.arg).map(summary)});
  if(c.action==='status'){
   const rows=store.list();return emit({retained:rows.length,capacity:16,remaining:16-rows.length,counts:Object.fromEntries(states.map(s=>[s,rows.filter(r=>r.state===s).length])),automaticRetry:false});
  }
  if(c.action==='compare')return emit(comparePortfolios(store,c.arg,c.tail[0]));
  const r=store.inspect(c.arg);
  if(c.action==='inspect')return emit(summary(r));
  if(c.action==='review')return emit({summary:summary(r),manifest:r.manifest});
  if(c.action==='assess')return emit(store.assess(c.arg));
  if(c.action==='export'){verifySpecialistOperatorRecord(r);return emit(r);}
  if(r.state!==(c.action==='recover'?'running':'awaiting_review'))deny('SPECIALIST_OPERATOR_INACTIVE');
  const verb={execute:'APPROVE',cancel:'CANCEL',recover:'RECOVER'}[c.action],command=verb+' '+r.reviewHash;
  emit({stage:c.action+'-review',manifest:r.manifest,state:r.state,reviewHash:r.reviewHash});
  if(await ask(command)!==command)return emit({state:'declined',eventId:c.arg});
  if(c.action==='execute'){
   const done=await store.execute({eventId:c.arg,reviewHash:r.reviewHash,confirmation:command});
   if(done.state==='completed')verifySpecialistOperatorRecord(done);
   return emit(summary(done));
  }
  if(c.action==='cancel')return emit(summary(store.cancel(c.arg)));
  return emit(summary(store.recover({eventId:c.arg,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'})));
 }finally{try{delivery?.close();store?.close();preview?.close();}finally{memory.close();}}
}
