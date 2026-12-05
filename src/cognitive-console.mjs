import {openSync,closeSync,fstatSync,readSync,constants,lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,dirname,basename,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {openMemoryStore} from './memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from './cognitive-memory.mjs';
import {resolveSelectedMemory,CONTEXT_CONSENT} from './contextual-memory.mjs';
import {analyzeCognitiveStrategy} from './unified-cognitive-strategy.mjs';
const deny=c=>{throw Error(c);};
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const scope=Object.freeze({actor:'local-operator',tenant:'local'});
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const cmp=(a,b)=>a<b?-1:a>b?1:0;
function privatePath(value,existing){
 if(typeof value!=='string'||!isAbsolute(value)||value.includes('\0'))deny('COGNITIVE_CONSOLE_INVALID_PATH');
 const path=join(realpathSync(dirname(value)),basename(value)),rel=relative(root,path);
 if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))deny('COGNITIVE_CONSOLE_REPOSITORY_PATH');
 let stat=null;
 try{stat=lstatSync(path);if(!stat.isFile()||stat.nlink!==1)deny('COGNITIVE_CONSOLE_INVALID_FILE');}
 catch(e){if(e.code!=='ENOENT'||existing)throw e;}
 return {path,stat};
}
function readRequest(path){
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NONBLOCK??0)|(constants.O_NOFOLLOW??0));
 try{
  const st=fstatSync(fd);if(!st.isFile()||st.size>65536)deny('COGNITIVE_CONSOLE_REQUEST_LIMIT');
  const bytes=Buffer.alloc(65537);let used=0;
  while(used<bytes.length){const n=readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
  if(used>65536)deny('COGNITIVE_CONSOLE_REQUEST_LIMIT');
  const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)),value=JSON.parse(raw);
  if(!exact(value,['eventId','refs','problem'])||!label(value.eventId))deny('COGNITIVE_CONSOLE_INVALID_REQUEST');
  return value;
 }finally{closeSync(fd);}
}
// Escape terminal control characters and bidi overrides in every output.
export function safeCognitiveJSON(v){
 return JSON.stringify(v).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}
export function parseCognitiveArgs(argv){
 const [command,memory,ledger,arg,...rest]=argv;
 const allowed=['prepare','approve','cancel','purge','inspect','list','compare'];
 if(!allowed.includes(command)||!memory||!ledger|| (command==='compare'?(!label(arg)||rest.length!==1||!label(rest[0])||arg===rest[0]):rest.length!==0)||(command==='list'?arg!==undefined:command==='prepare'?!arg:!label(arg)))deny('COGNITIVE_CONSOLE_INVALID_COMMAND');
 return {command,memory,ledger,arg,other:rest[0],interactive:['prepare','approve','cancel','purge'].includes(command)};
}
function compare(a,b){
 if(a.state!=='completed'||b.state!=='completed')deny('COGNITIVE_CONSOLE_COMPLETED_REQUIRED');
 const x=a.result.report,y=b.result.report;
 const selected=r=>r.strategy?.best?.selected??[];
 const old=selected(x),next=selected(y),oldGates=new Map(x.gates.map(g=>[g.optionId,g]));
 const comparable=same(a.manifest.problem,b.manifest.problem);
 const sourceMap=new Map(a.manifest.sources.map(s=>[s.id,s]));
 const changes=b.manifest.sources.filter(s=>!same(sourceMap.get(s.id),s)).map(s=>({id:s.id,revision:s.revision}));
 const removed=a.manifest.sources.filter(s=>!b.manifest.sources.some(n=>n.id===s.id)).map(s=>s.id);
 return {schema:'eternyx-cognitive-comparison-v1',baseline:{eventId:a.eventId,resultHash:a.result.resultHash,state:x.state,currentEvidence:a.currentEvidence,selected:old},candidate:{eventId:b.eventId,resultHash:b.result.resultHash,state:y.state,currentEvidence:b.currentEvidence,selected:next},sameReviewedProblem:comparable,addedSelections:next.filter(id=>!old.includes(id)),removedSelections:old.filter(id=>!next.includes(id)),changedSources:changes,removedSources:removed,gateChanges:y.gates.filter(g=>!same(oldGates.get(g.optionId),g)).map(g=>({optionId:g.optionId,before:oldGates.get(g.optionId)?.reasons??null,after:g.reasons,evidenceState:g.evidenceState})),improvementEstablished:false,executionAuthorized:false};
}
export async function runCognitiveConsole(argv,{write,ask}={}){
 const c=parseCognitiveArgs(argv);
 if(typeof write!=='function'||c.interactive&&typeof ask!=='function')deny('COGNITIVE_CONSOLE_INTERACTIVE_REQUIRED');
 const emit=v=>{write(safeCognitiveJSON(v));return v;};
 const memoryFile=privatePath(c.memory,true),ledgerFile=privatePath(c.ledger,c.command!=='prepare');
 if(memoryFile.path===ledgerFile.path||(ledgerFile.stat&&memoryFile.stat.dev===ledgerFile.stat.dev&&memoryFile.stat.ino===ledgerFile.stat.ino))deny('COGNITIVE_CONSOLE_DISTINCT_DATABASES');
 const store=openMemoryStore(memoryFile.path);let ledger=null;
 try{
  const mem=store.scope(scope);
  if(c.command==='prepare'){
   const request=readRequest(c.arg);
   const records=JSON.parse(resolveSelectedMemory(mem,request.refs,CONTEXT_CONSENT)).sort((a,b)=>cmp(a.id,b.id));
   // Validate the actual input and selected revisions before asking to retain.
   analyzeCognitiveStrategy(request.problem,records);
   const preview={scope,eventId:request.eventId,problem:request.problem,records,retentionConsent:RETENTION_CONSENT};
   const retentionHash=hash(preview);
   emit({stage:'retention-review',preview,retentionHash,plaintext:true,retainsAfterSourceDeletion:true});
   if(await ask('Type RETAIN '+retentionHash)!=='RETAIN '+retentionHash)return emit({state:'cancelled',retained:false});
   const current=JSON.parse(resolveSelectedMemory(mem,request.refs,CONTEXT_CONSENT)).sort((a,b)=>cmp(a.id,b.id));
   if(!same(current,records))deny('COGNITIVE_CONSOLE_STALE');
   const pinnedStore={scope:owner=>{
    if(!same(owner,scope))deny('COGNITIVE_CONSOLE_SCOPE');
    return {get:id=>{
     const record=mem.get(id),expected=records.find(r=>r.id===id);
     if(!record||!expected||!same({id:record.id,revision:record.revision,kind:record.kind,title:record.title,body:record.body},expected))deny('COGNITIVE_CONSOLE_STALE');
     return record;
    }};
   }};
   ledger=openCognitiveMemory(ledgerFile.path,{mode:'offline-review',scope,memoryStore:pinnedStore});
   const review=ledger.prepare({...request,consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT});
   if(review.manifest?.snapshotHash!==hash(records))deny('COGNITIVE_CONSOLE_STALE');
   return emit(review);
  }
  ledger=openCognitiveMemory(ledgerFile.path,{mode:'offline-review',scope,memoryStore:store});
  if(c.command==='list')return emit({records:ledger.list()});
  const review=ledger.inspect(c.arg);
  if(c.command==='inspect')return emit(review);
  if(c.command==='compare')return emit(compare(review,ledger.inspect(c.other)));
  emit({stage:c.command+'-review',review});
  const verb={approve:'APPROVE',cancel:'CANCEL',purge:'PURGE'}[c.command],confirmation=verb+' '+review.reviewHash;
  if(await ask('Type '+confirmation)!==confirmation)return emit({state:'declined',eventId:c.arg});
  if(c.command==='approve')return emit(ledger.execute({eventId:c.arg,reviewHash:review.reviewHash,confirmation}));
  if(c.command==='cancel')return emit(ledger.cancel(c.arg));
  return emit(ledger.purge({eventId:c.arg,reviewHash:review.reviewHash,confirmation}));
 }finally{try{ledger?.close();}finally{store.close();}}
}
