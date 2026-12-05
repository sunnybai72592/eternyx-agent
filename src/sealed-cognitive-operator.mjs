import {openSync,closeSync,fstatSync,readSync,writeFileSync,fsyncSync,lstatSync,realpathSync,linkSync,unlinkSync,constants} from 'node:fs';
import {isAbsolute,dirname,basename,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {runMissionOperator} from './cognitive-mission-operator.mjs';
import {safeCognitiveJSON} from './cognitive-console.mjs';
import {sealMissionEvidence,verifySealedMissionEvidence,evidenceHash} from './sealed-cognitive-evidence.mjs';
const deny=c=>{throw Error(c);};
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const owner={actor:'local-operator',tenant:'local'};
function platform(){if(typeof process.getuid!=='function'||typeof constants.O_NOFOLLOW!=='number')deny('SEALED_OPERATOR_PLATFORM');}
function directory(path){
 const s=lstatSync(path);
 if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0||realpathSync(path)!==path)deny('SEALED_OPERATOR_PRIVATE_DIR');
 return [s.dev,s.ino];
}
function privatePath(value){
 if(typeof value!=='string'||!isAbsolute(value)||value.includes('\0'))deny('SEALED_OPERATOR_PATH');
 const dir=dirname(value),path=join(dir,basename(value)),rel=relative(root,path);
 if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))deny('SEALED_OPERATOR_REPOSITORY_PATH');
 const identity=directory(dir);return {path,dir,identity};
}
function readPrivate(value,max,exactBytes){
 const {path}=privatePath(value),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|(constants.O_NONBLOCK??0));
 const b=Buffer.alloc(max+1);let n=0;
 try{
  const s=fstatSync(fd);
  if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.size>max||(exactBytes!==undefined&&s.size!==exactBytes))deny('SEALED_OPERATOR_PRIVATE_FILE');
  while(n<b.length){const k=readSync(fd,b,n,b.length-n,null);if(!k)break;n+=k;}
  if(n>max||(exactBytes!==undefined&&n!==exactBytes))deny('SEALED_OPERATOR_INPUT_LIMIT');
  return Buffer.from(b.subarray(0,n));
 }finally{b.fill(0);closeSync(fd);}
}
function absent(path){try{lstatSync(path);deny('SEALED_OPERATOR_EXISTS');}catch(e){if(e.code!=='ENOENT')throw e;}}
function publish(target,bytes){
 const sameDirectory=()=>{const a=directory(target.dir);if(a[0]!==target.identity[0]||a[1]!==target.identity[1])deny('SEALED_OPERATOR_DIRECTORY_CHANGED');};
 sameDirectory();absent(target.path);
 const temp=join(target.dir,'.eternyx-sealed-'+randomBytes(16).toString('hex'));
 let fd,created=false,linked=false;
 try{
  fd=openSync(temp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);created=true;
  writeFileSync(fd,bytes);fsyncSync(fd);closeSync(fd);fd=undefined;
  sameDirectory();linkSync(temp,target.path);linked=true;
  unlinkSync(temp);created=false;
  const dirfd=openSync(target.dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{fsyncSync(dirfd);}finally{closeSync(dirfd);}
 }catch(e){if(linked)deny('SEALED_OPERATOR_PUBLICATION_UNCERTAIN');throw e;}
 finally{if(fd!==undefined)closeSync(fd);if(created)try{unlinkSync(temp);}catch{/* ciphertext only */}}
}
export function parseSealedArgs(argv){
 const [command,...args]=argv;
 if(command==='seal'&&args.length===7){
  const [memory,decision,mission,eventId,reviewHash,keyFile,output]=args;
  if(!/^[A-Za-z0-9_-]{1,24}$/.test(eventId)||! /^[a-f0-9]{64}$/.test(reviewHash))deny('SEALED_OPERATOR_COMMAND');
  return {command,memory,decision,mission,eventId,reviewHash,keyFile,output,interactive:true};
 }
 if(command==='verify'&&args.length===4){
  const [input,eventId,reviewHash,keyFile]=args;
  if(!/^[A-Za-z0-9_-]{1,24}$/.test(eventId)||! /^[a-f0-9]{64}$/.test(reviewHash))deny('SEALED_OPERATOR_COMMAND');
  return {command,input,eventId,reviewHash,keyFile,interactive:false};
 }
 deny('SEALED_OPERATOR_COMMAND');
}
export async function runSealedOperator(argv,{write,ask}={}){
 platform();const c=parseSealedArgs(argv);
 if(typeof write!=='function'||c.interactive&&typeof ask!=='function')deny('SEALED_OPERATOR_INTERACTIVE_REQUIRED');
 const emit=v=>{write(safeCognitiveJSON(v));return v;},anchor={...owner,eventId:c.eventId,reviewHash:c.reviewHash};
 const key=readPrivate(c.keyFile,32,32);
 try{
  if(c.command==='verify'){
   const bytes=readPrivate(c.input,1400000);
   const envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
   return emit(verifySealedMissionEvidence(envelope,anchor,key));
  }
  const target=privatePath(c.output);absent(target.path);
  // The existing operator performs semantic verification and exact export review.
  // Its final plaintext packet is captured in memory, never emitted by this CLI.
  let preview=null;
  const packet=await runMissionOperator(['export',c.memory,c.decision,c.mission,c.eventId],{
   write:line=>{const value=JSON.parse(line);if(value.stage==='export-review'){preview=value;if(value.reviewHash!==c.reviewHash)deny('SEALED_OPERATOR_ANCHOR_MISMATCH');emit({...value,delivery:'encrypted-file'});}},
   ask:prompt=>{if(!preview)deny('SEALED_OPERATOR_REVIEW_MISSING');return ask(prompt);}
  });
  if(packet.state==='declined')return emit({state:'declined',published:false});
  const envelope=sealMissionEvidence(packet,anchor,key);
  const review={schema:'eternyx-sealed-publication-review-v1',anchor,packageHash:packet.packageHash,envelopeHash:evidenceHash(envelope),output:target.path,operation:'create-only'};
  const reviewHash=evidenceHash(review);
  emit({stage:'sealed-publication-review',review,reviewHash});
  if(await ask('Type SEAL '+reviewHash)!=='SEAL '+reviewHash)return emit({state:'declined',published:false});
  // Verify ciphertext before publication; no plaintext file is created.
  verifySealedMissionEvidence(envelope,anchor,key);
  const bytes=Buffer.from(JSON.stringify(envelope)+'\n');publish(target,bytes);
  return emit({state:'completed',published:true,bytes:bytes.length,envelopeHash:review.envelopeHash,reviewHash,overwritten:false,executionAuthorized:false});
 }finally{key.fill(0);}
}
