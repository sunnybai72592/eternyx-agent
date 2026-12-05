import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {openSync,closeSync,fstatSync,readSync,constants,lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,dirname,basename,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openMemoryStore} from './memory.mjs';
import {openCognitiveMemory} from './cognitive-memory.mjs';
import {createCognitiveMissionBridge} from './cognitive-mission-bridge.mjs';
import {openDurableCognitiveMissions,verifyDurableCognitiveResult,COGNITIVE_MISSION_RETENTION_CONSENT} from './durable-knowledge-missions.mjs';
import {CONTEXT_CONSENT} from './contextual-memory.mjs';
import {safeCognitiveJSON} from './cognitive-console.mjs';
const scope={actor:'local-operator',tenant:'local'};
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const deny=c=>{throw Error(c);};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,24}$/.test(v);
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const states=['awaiting_review','running','completed','failed','invalidated','cancelled','expired','interrupted'];
function privateFile(value,existing){
 if(typeof value!=='string'||!isAbsolute(value)||value.includes('\0'))deny('COGNITIVE_OPERATOR_PATH');
 const path=join(realpathSync(dirname(value)),basename(value)),rel=relative(root,path);
 if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))deny('COGNITIVE_OPERATOR_REPOSITORY_PATH');
 let stat=null;try{stat=lstatSync(path);if(!stat.isFile()||stat.nlink!==1)deny('COGNITIVE_OPERATOR_FILE');}catch(e){if(e.code!=='ENOENT'||existing)throw e;}
 return {path,stat};
}
function readJSON(path,max){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const stat=fstatSync(fd);if(!stat.isFile()||stat.size>max)deny('COGNITIVE_OPERATOR_INPUT_LIMIT');
  const b=Buffer.alloc(max+1);let n=0;
  while(n<b.length){const x=readSync(fd,b,n,b.length-n,null);if(!x)break;n+=x;}
  if(n>max)deny('COGNITIVE_OPERATOR_INPUT_LIMIT');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(0,n)));
 }finally{closeSync(fd);}
}
export function parseMissionOperatorArgs(argv){
 const [command,...args]=argv;
 if(command==='verify'){
  if(args.length!==3||!label(args[1])||!digest(args[2]))deny('COGNITIVE_OPERATOR_COMMAND');
  return {command,file:args[0],eventId:args[1],reviewHash:args[2],interactive:false};
 }
 const [memory,decision,mission,arg,...rest]=args;
 if(!memory||!decision||!mission||rest.length)deny('COGNITIVE_OPERATOR_COMMAND');
 const interactive=['prepare','approve','cancel','recover','export'].includes(command);
 if(command==='decisions'||command==='status'){if(arg!==undefined)deny('COGNITIVE_OPERATOR_COMMAND');}
 else if(command==='list'){if(arg!==undefined&&!states.includes(arg))deny('COGNITIVE_OPERATOR_COMMAND');}
 else if(command==='prepare'){if(!arg)deny('COGNITIVE_OPERATOR_COMMAND');}
 else if(!['approve','cancel','recover','export','inspect','assess'].includes(command)||!label(arg))deny('COGNITIVE_OPERATOR_COMMAND');
 return {command,memory,decision,mission,arg,interactive};
}
function brief(r){
 return {eventId:r.eventId,state:r.state,decisionEventId:r.manifest.mission.decision.eventId,selectedCount:r.manifest.mission.decision.selectedIds.length,taskCount:r.manifest.mission.mission.graph.tasks.length,expiresAt:r.manifest.expiresAt,reviewHash:r.reviewHash,resultHash:r.result?.resultHash??null};
}
export function verifyMissionPackage(packet,eventId,reviewHash){
 try{
  if(!label(eventId)||!digest(reviewHash)||!exact(packet,['schema','eventId','reviewHash','manifest','result','packageHash'])||packet.schema!=='eternyx-cognitive-mission-package-v1'||packet.eventId!==eventId||packet.reviewHash!==reviewHash||packet.manifest.eventId!==eventId||hash(packet.manifest)!==reviewHash||!verifyDurableCognitiveResult(packet.manifest,packet.result))return false;
  const {packageHash,...body}=packet;return packageHash===hash(body);
 }catch{return false;}
}
function packageFor(r){
 if(r.state!=='completed'||!verifyDurableCognitiveResult(r.manifest,r.result))deny('COGNITIVE_OPERATOR_COMPLETED_REQUIRED');
 const body={schema:'eternyx-cognitive-mission-package-v1',eventId:r.eventId,reviewHash:r.reviewHash,manifest:r.manifest,result:r.result};
 return {...body,packageHash:hash(body)};
}
export async function runMissionOperator(argv,{write,ask}={}){
 const c=parseMissionOperatorArgs(argv);
 if(typeof write!=='function'||c.interactive&&typeof ask!=='function')deny('COGNITIVE_OPERATOR_INTERACTIVE_REQUIRED');
 const emit=v=>{write(safeCognitiveJSON(v));return v;};
 if(c.command==='verify'){
  if(!verifyMissionPackage(readJSON(c.file,1048576),c.eventId,c.reviewHash))deny('COGNITIVE_OPERATOR_PACKAGE_DENIED');
  return emit({verified:true,eventId:c.eventId,reviewHash:c.reviewHash,currentEvidence:'not_checked',executionAuthenticated:false,executionAuthorized:false});
 }
 const m=privateFile(c.memory,true),d=privateFile(c.decision,true),q=privateFile(c.mission,!['prepare','decisions'].includes(c.command));
 const files=[m,d,q];
 for(let i=0;i<files.length;i++)for(let j=0;j<i;j++)if(files[i].path===files[j].path||(files[i].stat&&files[j].stat&&files[i].stat.dev===files[j].stat.dev&&files[i].stat.ino===files[j].stat.ino))deny('COGNITIVE_OPERATOR_DISTINCT_DATABASES');
 const memoryStore=openMemoryStore(m.path);let cognitiveMemory=null,queue=null;
 try{
  cognitiveMemory=openCognitiveMemory(d.path,{mode:'offline-review',scope,memoryStore});
  const opts={mode:'offline-review',scope,memoryStore,cognitiveMemory};
  if(c.command==='decisions')return emit({records:cognitiveMemory.list().filter(r=>r.state==='completed').map(r=>({eventId:r.eventId,decision:r.decision,selected:r.selected,currentEvidence:r.currentEvidence,eligibleForMission:r.decision==='candidate_for_manual_review'&&r.currentEvidence==='matches_reviewed_snapshot'}))});
  if(c.command==='prepare'){
   const input=readJSON(c.arg,65536);
   if(!exact(input,['eventId','decisionEventId','objective','mappings']))deny('COGNITIVE_OPERATOR_REQUEST');
   const request={...input,consent:CONTEXT_CONSENT};
   const bridge=createCognitiveMissionBridge(opts);let preview;
   try{preview=bridge.prepare(request).manifest;}finally{bridge.close();}
   const review={request,compiledMission:preview,retentionConsent:COGNITIVE_MISSION_RETENTION_CONSENT};
   const reviewHash=hash(review),expected=hash(preview);
   emit({stage:'retention-review',review,reviewHash,plaintext:true,retainsAfterSourceDeletion:true});
   if(await ask('Type RETAIN '+reviewHash)!=='RETAIN '+reviewHash)return emit({state:'declined',retained:false});
   queue=openDurableCognitiveMissions(q.path,opts);
   return emit(queue.prepare({...request,retentionConsent:COGNITIVE_MISSION_RETENTION_CONSENT},expected));
  }
  queue=openDurableCognitiveMissions(q.path,opts);
  if(c.command==='list')return emit({records:queue.list().filter(r=>!c.arg||r.state===c.arg).map(brief)});
  if(c.command==='status'){
   const rows=queue.list();return emit({capacity:16,used:rows.length,remaining:16-rows.length,counts:Object.fromEntries(states.map(s=>[s,rows.filter(r=>r.state===s).length])),automaticExecution:false});
  }
  if(c.command==='assess')return emit(queue.assess(c.arg));
  const record=queue.inspect(c.arg);
  if(c.command==='inspect')return emit(record);
  if(c.command==='export'){
   const packet=packageFor(record);
   // The operator already has read access to the ledger; export does not
   // create a file, and the exact package digest binds the disclosure.
   emit({stage:'export-review',eventId:record.eventId,reviewHash:record.reviewHash,packageHash:packet.packageHash,containsPlaintext:true});
   if(await ask('Type EXPORT '+packet.packageHash)!=='EXPORT '+packet.packageHash)return emit({state:'declined'});
   if(!same(queue.inspect(c.arg),record))deny('COGNITIVE_OPERATOR_CHANGED');
   return emit(packet);
  }
  emit({stage:c.command+'-review',record});
  const verb={approve:'APPROVE',cancel:'CANCEL',recover:'RECOVER'}[c.command],confirmation=verb+' '+record.reviewHash;
  if(await ask('Type '+confirmation)!==confirmation)return emit({state:'declined'});
  const current=queue.inspect(c.arg);
  if(current.reviewHash!==record.reviewHash||current.state!==record.state)deny('COGNITIVE_OPERATOR_CHANGED');
  if(c.command==='approve')return emit(await queue.execute({eventId:c.arg,reviewHash:record.reviewHash,confirmation}));
  if(c.command==='cancel')return emit(queue.cancel(c.arg));
  return emit(queue.recover({eventId:c.arg,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}));
 }finally{try{queue?.close();}finally{try{cognitiveMemory?.close();}finally{memoryStore.close();}}}
}
