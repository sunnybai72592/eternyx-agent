import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
// Interoperability with Universe src/core/octad/{artifacts,communication}.ts
// pinned to 6b98686e7bc61d479c1cc9feaba7f33cc89254b6.
export const octadEngines=Object.freeze(['nexus','cosmos','mnemos','axiom','nomos','regnum','apeiron','genesis']);
const deny=c=>{throw Error(c);};
const token=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=s=>createHash('sha256').update(s,'utf8').digest('hex');
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const digestObject=v=>hash(canonical(v));
const sorted=a=>[...a].sort();
function parse(raw){
 if(typeof raw!=='string'||Buffer.byteLength(raw)>262144)deny('OCTAD_ARTIFACT_LIMIT');
 let a;try{a=JSON.parse(raw);}catch{deny('OCTAD_INVALID_JSON');}
 let nodes=0;
 function visit(v,d){
  if(++nodes>20000||d>32)deny('OCTAD_COMPLEXITY_LIMIT');
  if(typeof v==='number'&&(!Number.isFinite(v)||Object.is(v,-0)))deny('OCTAD_INVALID_NUMBER');
  if(v!==null&&typeof v==='object')for(const [k,x] of Object.entries(v)){
   if(['__proto__','constructor','prototype'].includes(k))deny('OCTAD_UNSAFE_KEY');visit(x,d+1);
  }
 }
 visit(a,0);
 if(!exact(a,['version','id','engine','kind','createdAt','parentIds','payload'])||a.version!==1||!token(a.id)||!octadEngines.includes(a.engine)||!token(a.kind)||typeof a.createdAt!=='string'||!Number.isFinite(Date.parse(a.createdAt))||new Date(a.createdAt).toISOString()!==a.createdAt||!Array.isArray(a.parentIds)||a.parentIds.length>64||!a.parentIds.every(token)||new Set(a.parentIds).size!==a.parentIds.length||a.parentIds.includes(a.id))deny('OCTAD_INVALID_ARTIFACT');
 return a;
}
// Upstream v1 domain separator is a literal backslash followed by n.
const artifactHash=a=>hash('eternyx-artifact-v1\\n'+canonical(a));
export function octadArtifactDigest(raw){return artifactHash(parse(raw));}
function analyze(expected,raws){
 if(!Array.isArray(raws)||raws.length!==expected.length||raws.some(r=>typeof r!=='string')||raws.reduce((n,r)=>n+Buffer.byteLength(r),0)>1048576)deny('OCTAD_BUNDLE_LIMIT');
 const byId=new Map(),trusted=new Map(expected.map(x=>[x.id,x.digest]));
 for(const raw of raws){
  const a=parse(raw),digest=artifactHash(a);
  if(byId.has(a.id)||trusted.get(a.id)!==digest)deny('OCTAD_ARTIFACT_MISMATCH');
  byId.set(a.id,{a,digest});
 }
 const order=[],depth=new Map(),visiting=new Set();
 function visit(id){
  if(depth.has(id))return depth.get(id);
  if(visiting.has(id))deny('OCTAD_LINEAGE_CYCLE');
  const entry=byId.get(id);if(!entry)deny('OCTAD_MISSING_PARENT');
  visiting.add(id);
  const d=entry.a.parentIds.reduce((max,p)=>Math.max(max,visit(p)+1),0);
  visiting.delete(id);depth.set(id,d);order.push(id);return d;
 }
 for(const id of sorted(byId.keys()))visit(id);
 const parents=new Set([...byId.values()].flatMap(({a})=>a.parentIds));
 return {artifacts:order.map(id=>{const {a,digest}=byId.get(id);return {id,engine:a.engine,kind:a.kind,createdAt:a.createdAt,parentIds:[...a.parentIds],digest,depth:depth.get(id)};}),
  engines:octadEngines.map(engine=>({engine,count:[...byId.values()].filter(({a})=>a.engine===engine).length})),
  roots:order.filter(id=>depth.get(id)===0),leaves:order.filter(id=>!parents.has(id)),
  maxDepth:Math.max(...depth.values()),payloadsDisclosed:false,networkUsed:false,externalActions:false};
}
// Expected digest manifest is a separate trusted operator input. Neither
// imported artifacts nor their payloads provide authority or trusted scope.
export function createOctadArtifactReview({mode='locked',scope,expected,clock=Date.now}={}){
 if(mode!=='offline-review')deny('OCTAD_REVIEW_LOCKED');
 if(!exact(scope,['actor','tenant'])||!Object.values(scope).every(token)||typeof clock!=='function'||!Array.isArray(expected)||expected.length<1||expected.length>64||!expected.every(x=>exact(x,['id','digest'])&&token(x.id)&&hex(x.digest))||new Set(expected.map(x=>x.id)).size!==expected.length)deny('OCTAD_INVALID_CONFIG');
 const owner={actor:scope.actor,tenant:scope.tenant},pins=expected.map(x=>({id:x.id,digest:x.digest})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 let last=-1,run=null,raws=null;
 const now=()=>{const t=clock();if(!Number.isSafeInteger(t)||t<0||t>Number.MAX_SAFE_INTEGER-300000||t<last)deny('OCTAD_INVALID_CLOCK');last=t;return t;};
 const view=()=>structuredClone(run);
 function refresh(){if(run?.state==='awaiting_review'&&now()>=run.expiresAt){run.state='expired';raws=null;}}
 function prepare(input){
  if(run)deny('OCTAD_REVIEW_ALREADY_USED');
  if(!Array.isArray(input)||input.some(x=>typeof x!=='string'))deny('OCTAD_INVALID_INPUT');
  const validated=analyze(pins,input),t=now();
  const manifest={schema:'eternyx-octad-artifact-review-v1',scope:owner,expected:pins,artifactCount:validated.artifacts.length,externalActions:false};
  raws=[...input];run={id:randomUUID(),manifest,reviewHash:digestObject(manifest),state:'awaiting_review',createdAt:t,expiresAt:t+300000,result:null};return view();
 }
 function execute(req){
  refresh();
  if(run?.state!=='awaiting_review')deny('OCTAD_REVIEW_INACTIVE');
  if(!exact(req,['id','reviewHash','confirmation'])||req.id!==run.id||req.reviewHash!==run.reviewHash||req.confirmation!=='APPROVE '+run.reviewHash)deny('OCTAD_APPROVAL_REQUIRED');
  run.state='running';
  try{
   const body={schema:'eternyx-octad-artifact-result-v1',reviewHash:run.reviewHash,report:analyze(pins,raws)};
   run.result={...body,resultHash:digestObject(body)};run.state='completed';
  }catch{run.state='failed';run.result=null;}
  finally{raws=null;}
  return view();
 }
 function cancel(){refresh();if(run?.state!=='awaiting_review')deny('OCTAD_REVIEW_INACTIVE');run.state='cancelled';raws=null;return view();}
 function verifyReceipt(receipt,originals){
  if(run?.state!=='completed')return false;
  try{const body={schema:'eternyx-octad-artifact-result-v1',reviewHash:run.reviewHash,report:analyze(pins,originals)};
   return isDeepStrictEqual(receipt,{...body,resultHash:digestObject(body)});
  }catch{return false;}
 }
 return Object.freeze({prepare,execute,cancel,inspect(){refresh();return view();},verifyReceipt});
}
