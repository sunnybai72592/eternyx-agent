import {openSync,closeSync,writeFileSync,fsyncSync,linkSync,unlinkSync,mkdtempSync,rmdirSync,constants} from 'node:fs';
import {dirname,join,basename} from 'node:path';
import {verifyReviewedIntakeRecord} from './reviewed-intake-verifier.mjs';
// Trusted local POSIX directory; no remote or hostile-directory boundary.
export function exportReviewedEvidence({record,expectedHash,owner,destination}){
 if(typeof destination!=='string'||!destination||destination.includes('\0')||!basename(destination).endsWith('.json'))throw Error('INVALID_DESTINATION');
 const verified=verifyReviewedIntakeRecord(record,expectedHash,owner);
 const payload=JSON.stringify(record);
 const bytes=Buffer.byteLength(payload,'utf8');
 if(bytes>1048576)throw Error('RECORD_TOO_LARGE');
 // Verify the serialized representation as well, before any filesystem mutation.
 verifyReviewedIntakeRecord(JSON.parse(payload),expectedHash,owner);
 const dir=mkdtempSync(join(dirname(destination),'.eternyx-evidence-'));
 const temp=join(dir,'record');
 let fd;
 try{
  fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
  writeFileSync(fd,payload,'utf8');
  fsyncSync(fd);
  closeSync(fd);fd=undefined;
  // Atomic publication without replacing an existing destination.
  linkSync(temp,destination);
  return {schema:'eternyx-evidence-export-v1',bytes,reviewHash:verified.reviewHash,taskCount:verified.taskCount,exported:true,authenticityVerified:false};
 }finally{
  if(fd!==undefined)closeSync(fd);
  try{unlinkSync(temp)}catch(e){if(e.code!=='ENOENT')throw e}
  rmdirSync(dir);
 }
}
