import {createPublicKey,createHash,verify} from 'node:crypto';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const label=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const contract='eternyx-universe-status-v1';
const issuer='eternyx-universe',audience='eternyx-agent';
const pillars=[
 ['developer-studio','/developer-studio'],['cybersecurity','/cybersecurity'],['automation','/automation'],
 ['ai-arsenal','/ai-arsenal'],['education','/education'],['workspace','/workspace'],['services','/services-hub'],
 ['cloud-integrations','/integrations'],['ai-video','/ai-arsenal/video']
];
const octad=['sandbox','universe','constellation','replay','laws','kingdom','multiverse','evolve'];
const catalog=Object.freeze([...pillars.map(([id,referenceRoute])=>Object.freeze({id,group:'pillar',referenceRoute})),...octad.map(id=>Object.freeze({id:'octad-'+id,group:'octad',referenceRoute:null}))]);
const ids=new Set(catalog.map(x=>x.id));
export function universeCatalog(){return structuredClone(catalog);}
// Fixed canonical representation; only status metadata, no links, actions, secrets,
// arbitrary descriptions, identity tokens, or resource identifiers besides scope.
export function encodeUniverseStatus(s){
 if(!exact(s,['contract','issuer','audience','owner','tenant','nonce','issuedAt','expiresAt','sourceRevision','capabilities'])||s.contract!==contract||s.issuer!==issuer||s.audience!==audience||!label(s.owner)||!label(s.tenant)||typeof s.nonce!=='string'||!/^[a-f0-9]{32}$/.test(s.nonce)||!integer(s.issuedAt,0,Number.MAX_SAFE_INTEGER-300000)||!integer(s.expiresAt,s.issuedAt+1,s.issuedAt+300000)||typeof s.sourceRevision!=='string'||!/^[a-f0-9]{40}$/.test(s.sourceRevision)||!Array.isArray(s.capabilities)||s.capabilities.length<1||s.capabilities.length>17)deny('INVALID_UNIVERSE_STATUS');
 const seen=new Set(),capabilities=[];
 for(const c of s.capabilities){
  if(!exact(c,['id','status'])||!ids.has(c.id)||seen.has(c.id)||!['available','degraded','locked','unknown'].includes(c.status))deny('INVALID_CAPABILITY_STATUS');
  seen.add(c.id);capabilities.push({id:c.id,status:c.status});
 }
 capabilities.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 return JSON.stringify({contract,issuer,audience,owner:s.owner,tenant:s.tenant,nonce:s.nonce,issuedAt:s.issuedAt,expiresAt:s.expiresAt,sourceRevision:s.sourceRevision,capabilities});
}
// Offline rehearsal, not a remote authorization gateway. Public key is supplied
// by a trusted operator out of band, never by an envelope or model.
export function createUniverseBridge({mode='locked',owner,tenant,publicKey,clock=Date.now,maxReplay=128}={}){
 if(mode!=='offline-rehearsal')deny('UNIVERSE_BRIDGE_LOCKED');
 if(!label(owner)||!label(tenant)||typeof clock!=='function'||!integer(maxReplay,1,256))deny('INVALID_BRIDGE_CONFIG');
 let key;
 try{if(publicKey?.type!=='public'&&(typeof publicKey!=='string'||!publicKey.startsWith('-----BEGIN PUBLIC KEY-----\n')||!publicKey.trimEnd().endsWith('-----END PUBLIC KEY-----')))throw Error();key=publicKey?.type==='public'?publicKey:createPublicKey(publicKey);if(key.type!=='public'||key.asymmetricKeyType!=='ed25519')throw Error();}catch{deny('INVALID_TRUST_KEY');}
 const seen=new Map();let latestIssued=-1,lastObservedTime=-1;
 const now=()=>{const t=clock();if(!integer(t,0,Number.MAX_SAFE_INTEGER)||t<lastObservedTime)deny('INVALID_CLOCK');lastObservedTime=t;return t;};
 function accept(envelope){
  if(!exact(envelope,['snapshot','signature'])||typeof envelope.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(envelope.signature))deny('INVALID_ENVELOPE');
  const canonical=encodeUniverseStatus(envelope.snapshot),s=JSON.parse(canonical);
  if(s.owner!==owner||s.tenant!==tenant)deny('UNIVERSE_SCOPE_DENIED');
  const sig=Buffer.from(envelope.signature,'base64url');
  if(sig.length!==64||sig.toString('base64url')!==envelope.signature||!verify(null,Buffer.from(canonical,'utf8'),key,sig))deny('UNIVERSE_SIGNATURE_DENIED');
  const t=now();
  if(t<s.issuedAt||t>=s.expiresAt)deny('UNIVERSE_STATUS_EXPIRED');
  if(s.issuedAt<latestIssued)deny('UNIVERSE_STATUS_OUT_OF_ORDER');
  for(const [nonce,expiry] of seen)if(expiry<=t)seen.delete(nonce);
  if(seen.has(s.nonce))deny('UNIVERSE_REPLAY_DENIED');
  if(seen.size>=maxReplay)deny('UNIVERSE_REPLAY_CAPACITY');
  seen.set(s.nonce,s.expiresAt);latestIssued=s.issuedAt;
  const reported=new Map(s.capabilities.map(c=>[c.id,c.status]));
  return {contract,issuer,audience,sourceRevision:s.sourceRevision,issuedAt:s.issuedAt,expiresAt:s.expiresAt,evidenceHash:createHash('sha256').update(canonical).digest('hex'),signatureVerified:true,sourceClaimsOnly:true,capabilities:catalog.map(c=>({...c,reportedStatus:reported.get(c.id)??'unknown',reported:reported.has(c.id),execution:'locked'})),networkUsed:false,externalActions:false};
 }
 function execute(){deny('UNIVERSE_EXECUTION_LOCKED');}
 return Object.freeze({accept,execute,catalog:universeCatalog});
}
