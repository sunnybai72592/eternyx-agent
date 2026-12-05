import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,linkSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {validateQualificationReport} from './reviewed-model-qualification-operator.mjs';
const hash=r=>createHash('sha256').update(JSON.stringify(r)).digest('hex');
function canonical(r){const v=validateQualificationReport(r);return {schema:v.schema,model:v.model,modelDigest:v.modelDigest,rows:v.rows.map(x=>({index:x.index,passed:x.passed,executed:x.executed})),passed:v.passed,authenticityVerified:false}}
export function sealQualification(report){
 const r=canonical(report);
 return {schema:'eternyx-qualification-evidence-v1',report:r,sha256:hash(r)};
}
export function verifyQualificationEvidence(e,expectedHash){
 if(!e||typeof e!=='object'||Object.keys(e).length!==3||e.schema!=='eternyx-qualification-evidence-v1'||typeof expectedHash!=='string'||!/^[a-f0-9]{64}$/.test(expectedHash))throw Error('INVALID_EVIDENCE');
 const sealed=sealQualification(e.report);
 if(sealed.sha256!==e.sha256||sealed.sha256!==expectedHash)throw Error('EVIDENCE_MISMATCH');
 return {consistent:true,passed:sealed.report.passed,model:sealed.report.model,sha256:sealed.sha256,authenticityVerified:false};
}
export function parseQualificationEvidence(text){
 if(typeof text!=='string'||Buffer.byteLength(text)>16384)throw Error('EVIDENCE_LIMIT');
 return JSON.parse(text);
}
// Trusted local POSIX destination directory; no overwrite or automatic publication.
export function publishQualificationEvidence({evidence,expectedHash,command,destination}={}){
 const verified=verifyQualificationEvidence(evidence,expectedHash);
 if(command!=='EXPORT '+expectedHash)throw Error('EXACT_EXPORT_REQUIRED');
 if(typeof destination!=='string'||!destination.endsWith('.json')||destination.includes('\0'))throw Error('INVALID_DESTINATION');
 const data=JSON.stringify(sealQualification(evidence.report))+'\n';
 const dir=mkdtempSync(join(dirname(destination),'.qualification-'));
 try{const file=join(dir,'report');writeFileSync(file,data,{flag:'wx',mode:0o600,flush:true});linkSync(file,destination)}
 finally{rmSync(dir,{recursive:true,force:true})}
 return {...verified,bytes:Buffer.byteLength(data)};
}
