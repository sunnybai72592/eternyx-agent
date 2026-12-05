import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyMissionPackage} from './cognitive-mission-operator.mjs';
const SCHEMA='eternyx-sealed-cognitive-evidence-v1',MAX=1048576;
const deny=c=>{throw Error(c);};
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const label=(v,n)=>typeof v==='string'&&v.length>=1&&v.length<=n&&/^[A-Za-z0-9_-]+$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export const evidenceHash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function anchorFor(a){
 if(!exact(a,['actor','tenant','eventId','reviewHash'])||!label(a.actor,64)||!label(a.tenant,64)||!label(a.eventId,24)||!digest(a.reviewHash))deny('SEALED_EVIDENCE_ANCHOR');
 return {actor:a.actor,tenant:a.tenant,eventId:a.eventId,reviewHash:a.reviewHash};
}
function keyCheck(key){if(!Buffer.isBuffer(key)||key.length!==32)deny('SEALED_EVIDENCE_KEY');}
function packetCheck(p,a){
 if(!verifyMissionPackage(p,a.eventId,a.reviewHash)||!same(p.manifest.scope,{actor:a.actor,tenant:a.tenant}))deny('SEALED_EVIDENCE_PACKAGE');
}
function decode(s,max,bytes){
 if(typeof s!=='string'||s.length>Math.ceil(max*4/3)||! /^[A-Za-z0-9_-]+$/.test(s))deny('SEALED_EVIDENCE_FORMAT');
 const b=Buffer.from(s,'base64url');
 if(b.length>max||(bytes!==undefined&&b.length!==bytes)||b.toString('base64url')!==s)deny('SEALED_EVIDENCE_FORMAT');
 return b;
}
const aad=a=>Buffer.from(JSON.stringify([SCHEMA,'AES-256-GCM',a.actor,a.tenant,a.eventId,a.reviewHash]));
export function sealMissionEvidence(packet,anchor,key){
 const a=anchorFor(anchor);keyCheck(key);packetCheck(packet,a);
 const plain=Buffer.from(JSON.stringify(packet));
 try{
  if(plain.length>MAX)deny('SEALED_EVIDENCE_LIMIT');
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  cipher.setAAD(aad(a));const ciphertext=Buffer.concat([cipher.update(plain),cipher.final()]);
  // No mission identifiers or review anchors are stored in cleartext.
  return {schema:SCHEMA,algorithm:'AES-256-GCM',nonce:nonce.toString('base64url'),ciphertext:ciphertext.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')};
 }finally{plain.fill(0);}
}
export function verifySealedMissionEvidence(envelope,anchor,key){
 const a=anchorFor(anchor);keyCheck(key);
 if(!exact(envelope,['schema','algorithm','nonce','ciphertext','tag'])||envelope.schema!==SCHEMA||envelope.algorithm!=='AES-256-GCM')deny('SEALED_EVIDENCE_FORMAT');
 const nonce=decode(envelope.nonce,12,12),tag=decode(envelope.tag,16,16),ciphertext=decode(envelope.ciphertext,MAX);
 let first,tail,plain,packet;
 try{
  const cipher=createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  cipher.setAAD(aad(a));cipher.setAuthTag(tag);
  first=cipher.update(ciphertext);tail=cipher.final();plain=Buffer.concat([first,tail]);
  packet=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
 }catch{deny('SEALED_EVIDENCE_AUTH_FAILED');}
 finally{first?.fill(0);tail?.fill(0);plain?.fill(0);}
 packetCheck(packet,a);
 return {verified:true,eventId:a.eventId,reviewHash:a.reviewHash,packageHash:packet.packageHash,currentEvidence:'not_checked',executionAuthenticated:false,executionAuthorized:false};
}
