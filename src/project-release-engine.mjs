import {createHash,randomUUID} from 'node:crypto';
import {posix} from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';
import {validEngineeringPath,buildEngineeringPatch} from './engineering-patch.mjs';
const deny=code=>{throw Error(code);};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v);
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const text=(v,max)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v)<=max;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const digest=v=>createHash('sha256').update(v).digest('hex');
const order=(a,b)=>a<b?-1:a>b?1:0;
const js=p=>/\.(?:mjs|js)$/.test(p);
const json=p=>p.endsWith('.json');
const invalid=()=>deny('INVALID_PROJECT_RELEASE');
function filesFor(files){
 if(!Array.isArray(files)||!int(files.length,1,24))invalid();
 const names=new Set(),result=[];
 for(const f of files){
  if(!exact(f,['path','content'])||!validEngineeringPath(f.path)||!text(f.content,16384)||names.has(f.path.toLowerCase()))invalid();
  names.add(f.path.toLowerCase());result.push({path:f.path,content:f.content});
 }
 if(Buffer.byteLength(JSON.stringify(result))>131072||result.filter(f=>js(f.path)).length>12)deny('PROJECT_RELEASE_LIMIT');
 return result.sort((a,b)=>order(a.path,b.path));
}
// Deliberately a lexical candidate scanner, not a JavaScript parser or bundler.
// A dependency candidate can occur in a comment or multiline string.
function references(file,known){
 if(!js(file.path))return [];
 const found=new Set();
 const pattern=/^\s*(?:import\s*(?:[^'"\n;]*?\s+from\s*)?|export\s+[^'"\n;]*?\s+from\s*)['"]([^'"\r\n]+)['"]/gm;
 for(const match of file.content.matchAll(pattern)){
  const spec=match[1];if(spec.length>160)continue;
  found.add(spec);
 }
 return [...found].sort(order).map(spec=>{
  if(!spec.startsWith('./')&&!spec.startsWith('../'))return {from:file.path,specifier:spec,kind:'external-or-other',target:null};
  const target=posix.normalize(posix.join(posix.dirname(file.path),spec));
  return {from:file.path,specifier:spec,kind:known.has(target)?'internal':'unresolved-relative',target};
 });
}
function inventory(files){
 const known=new Set(files.map(f=>f.path));
 const entries=files.map(f=>({path:f.path,bytes:Buffer.byteLength(f.content),sha256:digest(f.content),lines:f.content?f.content.split('\n').length-(f.content.endsWith('\n')?1:0):0,validation:js(f.path)?'node-module-syntax':json(f.path)?'json-parse':'not-language-checked'}));
 const refs=files.flatMap(f=>references(f,known));
 return {entries,references:refs,unresolved:refs.filter(r=>r.kind==='unresolved-relative'),external:refs.filter(r=>r.kind==='external-or-other')};
}
function affected(before,after,changed){
 const impacted=new Set(changed),edges=[...before.references,...after.references].filter(r=>r.kind==='internal');
 for(let i=0;i<24;i++){const n=impacted.size;for(const e of edges)if(impacted.has(e.target))impacted.add(e.from);if(n===impacted.size)break;}
 return [...impacted].sort(order);
}
function assertionsFor(assertions,known){
 if(!Array.isArray(assertions)||assertions.length>12)invalid();
 const names=new Set();
 return assertions.map(a=>{
  if(!a||!id(a.id)||names.has(a.id)||!known.has(a.path))invalid();names.add(a.id);
  if(a.kind==='contains'||a.kind==='absent'){
   if(!exact(a,['id','path','kind','value'])||!text(a.value,512)||!a.value.length)invalid();
   return {id:a.id,path:a.path,kind:a.kind,value:a.value};
  }
  if(a.kind==='json-equals'){
   if(!exact(a,['id','path','kind','keys','value'])||!json(a.path)||!Array.isArray(a.keys)||a.keys.length>8||!a.keys.every(k=>text(k,80)&&!['__proto__','constructor','prototype'].includes(k))||!(a.value===null||typeof a.value==='boolean'||typeof a.value==='number'&&Number.isFinite(a.value)||text(a.value,512)))invalid();
   return {id:a.id,path:a.path,kind:a.kind,keys:[...a.keys],value:a.value};
  }
  invalid();
 });
}
function assertionResult(a,files){
 const source=files.find(f=>f.path===a.path).content;
 if(a.kind==='contains')return source.includes(a.value);
 if(a.kind==='absent')return !source.includes(a.value);
 try{
  let v=JSON.parse(source);
  for(const k of a.keys){if(v===null||typeof v!=='object'||!Object.hasOwn(v,k))return false;v=v[k];}
  return same(v,a.value);
 }catch{return false;}
}
// Read-only admission for engineering workflow plans; no source execution.
export function inspectProjectSource(files,assertions=[]){
 const source=filesFor(files),known=new Map(source.map(f=>[f.path,f]));
 return {files:source,inventory:inventory(source),assertions:assertionsFor(assertions,known)};
}
export function compileProjectRelease(request){
 if(!exact(request,['eventId','projectId','revision','objective','files','changes','assertions'])||!id(request.eventId)||!id(request.projectId)||!int(request.revision,1,999999)||!text(request.objective,2000)||!request.objective.trim()||!Array.isArray(request.changes)||!int(request.changes.length,1,3))invalid();
 const before=filesFor(request.files),known=new Map(before.map(f=>[f.path,f])),seen=new Set();
 const changes=request.changes.map(c=>{
  if(!exact(c,['path','content'])||!known.has(c.path)||seen.has(c.path)||!text(c.content,16384)||known.get(c.path).content===c.content)invalid();
  seen.add(c.path);const original=known.get(c.path).content;
  return {path:c.path,before:original,after:c.content,beforeHash:hash(original),afterHash:hash(c.content)};
 }).sort((a,b)=>order(a.path,b.path));
 const after=filesFor(before.map(f=>({path:f.path,content:changes.find(c=>c.path===f.path)?.after??f.content})));
 const assertions=assertionsFor(request.assertions,known);
 const source=inventory(before),candidate=inventory(after),impact=affected(source,candidate,changes.map(c=>c.path));
 const patchManifest={revision:request.revision,objective:request.objective,changes};
 const patch=buildEngineeringPatch(patchManifest);
 const unchanged=source.entries.filter(f=>!seen.has(f.path)).map(f=>({path:f.path,sha256:f.sha256}));
 const regression=assertions.map(a=>({id:a.id,before:assertionResult(a,before),after:assertionResult(a,after)}));
 const referenceKey=r=>JSON.stringify(r);
 const oldRefs=new Set(source.unresolved.map(referenceKey));
 const addedUnresolved=candidate.unresolved.filter(r=>!oldRefs.has(referenceKey(r)));
 return {eventId:request.eventId,projectId:request.projectId,revision:request.revision,targetRevision:request.revision+1,objective:request.objective,before,after,assertions,source,candidate,impact,patchManifest,patch,unchanged,regression,addedUnresolved};
}
function syntax(file,cache){
 const key=(js(file.path)?'module':'json')+':'+digest(file.content);
 if(cache.has(key))return cache.get(key);
 let passed=false;
 if(json(file.path)){try{JSON.parse(file.content);passed=true;}catch{}}
 else{
  // Parse only: no project files, imports, package scripts, or user command.
  const result=spawnSync(process.execPath,['--check','--input-type=module'],{input:file.content,encoding:'utf8',timeout:2000,maxBuffer:65536,env:{},windowsHide:true});
  if(result.error||result.signal||typeof result.status!=='number')deny('PROJECT_SYNTAX_CHECK_UNAVAILABLE');
  passed=result.status===0;
 }
 cache.set(key,passed);return passed;
}
function runChecks(plan){
 const cache=new Map();
 const checks=plan.before.filter(f=>js(f.path)||json(f.path)).map(f=>({path:f.path,kind:js(f.path)?'node-module-syntax':'json-parse',before:syntax(f,cache),after:syntax(plan.after.find(x=>x.path===f.path),cache)}));
 const unchanged=plan.unchanged.every(f=>digest(plan.after.find(x=>x.path===f.path).content)===f.sha256);
 const changed=plan.patchManifest.changes.every(c=>hash(plan.before.find(f=>f.path===c.path).content)===c.beforeHash&&hash(plan.after.find(f=>f.path===c.path).content)===c.afterHash);
 const gate=unchanged&&changed&&checks.every(c=>c.after)&&plan.regression.every(c=>c.after)&&plan.addedUnresolved.length===0;
 return {checks,unchanged,changed,gate};
}
function receiptFor(plan,reviewHash,evidence){
 const release={projectId:plan.projectId,revision:plan.targetRevision,sourceHash:hash(plan.source.entries),candidateHash:hash(plan.candidate.entries),patchSha256:plan.patch.patchSha256,affectedPaths:plan.impact,validation:'syntax-and-declarative-assertions',releaseGate:evidence.gate?'passed':'blocked'};
 const body={schema:'eternyx-project-release-receipt-v1',reviewHash,release,evidence,regression:plan.regression,addedUnresolved:plan.addedUnresolved,projectCodeExecuted:false,repositoryWritten:false,externalActions:false};
 return {...body,resultHash:hash(body)};
}
export function createProjectReleaseEngine({mode='locked',scope,clock=Date.now,maxRuns=8}={}){
 if(mode!=='local-rehearsal')deny('PROJECT_RELEASE_LOCKED');
 if(!exact(scope,['actor','tenant'])||!id(scope.actor)||!id(scope.tenant)||typeof clock!=='function'||!int(maxRuns,1,16))invalid();
 const owner={actor:scope.actor,tenant:scope.tenant},runs=new Map(),events=new Map();let last=-1;
 const now=()=>{const n=clock();if(!int(n,0,Number.MAX_SAFE_INTEGER-300000)||n<last)deny('INVALID_CLOCK');last=n;return n;};
 const guard=ctx=>{if(!exact(ctx,['actor','tenant'])||ctx.actor!==owner.actor||ctx.tenant!==owner.tenant)deny('PROJECT_SCOPE_DENIED');};
 const get=(ctx,id)=>{guard(ctx);const r=runs.get(id);if(!r)deny('PROJECT_RUN_DENIED');if(r.state==='awaiting_review'&&now()>=r.expiresAt)r.state='expired';return r;};
 const copy=v=>structuredClone(v);
 function prepare(ctx,request){
  guard(ctx);const plan=compileProjectRelease(request),manifest={schema:'eternyx-project-release-review-v1',scope:{...owner},plan},reviewHash=hash(manifest);
  if(events.has(plan.eventId)){const r=get(ctx,events.get(plan.eventId));if(r.reviewHash!==reviewHash)deny('PROJECT_EVENT_CONFLICT');return copy(r);}
  if(runs.size>=maxRuns)deny('PROJECT_RELEASE_CAPACITY');
  const t=now(),r={id:randomUUID(),manifest,reviewHash,createdAt:t,expiresAt:t+300000,state:'awaiting_review',result:null,error:null};
  runs.set(r.id,r);events.set(plan.eventId,r.id);return copy(r);
 }
 function execute(ctx,approval){
  if(!exact(approval,['id','reviewHash','confirmation']))deny('PROJECT_APPROVAL_REQUIRED');
  const r=get(ctx,approval.id);
  if(r.state!=='awaiting_review')deny('PROJECT_RUN_INACTIVE');
  if(approval.reviewHash!==r.reviewHash||approval.confirmation!=='APPROVE '+r.reviewHash||hash(r.manifest)!==r.reviewHash)deny('PROJECT_APPROVAL_REQUIRED');
  r.state='running';
  try{r.result=receiptFor(r.manifest.plan,r.reviewHash,runChecks(r.manifest.plan));r.state='completed';}
  catch(e){r.state='failed';r.error=e.message==='PROJECT_SYNTAX_CHECK_UNAVAILABLE'?e.message:'PROJECT_CHECK_FAILED';}
  return copy(r);
 }
 function cancel(ctx,id){const r=get(ctx,id);if(r.state!=='awaiting_review')deny('PROJECT_RUN_INACTIVE');r.state='cancelled';return copy(r);}
 function verify(ctx,id,receipt){const r=get(ctx,id);if(r.state!=='completed'||!same(r.result,receipt))return false;const {resultHash,...body}=receipt;return resultHash===hash(body)&&body.reviewHash===r.reviewHash;}
 function exportRelease(ctx,request){
  if(!exact(request,['id','reviewHash','confirmation']))deny('PROJECT_APPROVAL_REQUIRED');
  const r=get(ctx,request.id);
  if(r.state!=='completed'||!verify(ctx,r.id,r.result)||r.result.release.releaseGate!=='passed')deny('PROJECT_RELEASE_BLOCKED');
  if(request.reviewHash!==r.reviewHash||request.confirmation!=='EXPORT '+r.reviewHash)deny('PROJECT_APPROVAL_REQUIRED');
  const body={schema:'eternyx-project-release-package-v1',manifest:r.manifest,reviewHash:r.reviewHash,receipt:r.result,patch:r.manifest.plan.patch};
  const pkg=copy({...body,packageHash:hash(body)});verifyProjectReleasePackage(pkg);return pkg;
 }
 function history(ctx){
  guard(ctx);
  return [...runs.keys()].reverse().map(id=>{
   const r=get(ctx,id),p=r.manifest.plan;
   return {id,projectId:p.projectId,revision:p.revision,targetRevision:p.targetRevision,state:r.state,reviewHash:r.reviewHash,releaseGate:r.result?.release.releaseGate??null};
  });
 }
 return Object.freeze({prepare,execute,cancel,verify,exportRelease,exportPackage:exportRelease,history,inspect:(ctx,id)=>copy(get(ctx,id)),status:ctx=>{guard(ctx);return {active:false,retained:runs.size};}});
}
export const PROJECT_PACKAGE_MAX_BYTES=1048576;
function requestFrom(plan){
 if(!plan||!Array.isArray(plan.patchManifest?.changes))invalid();
 return {eventId:plan.eventId,projectId:plan.projectId,revision:plan.revision,objective:plan.objective,files:plan.before,changes:plan.patchManifest.changes.map(c=>({path:c.path,content:c.after})),assertions:plan.assertions};
}
export function verifyProjectReleasePackage(pkg){
 if(!exact(pkg,['schema','manifest','reviewHash','receipt','patch','packageHash'])||pkg.schema!=='eternyx-project-release-package-v1')invalid();
 let encoded;try{encoded=JSON.stringify(pkg);}catch{invalid();}
 if(Buffer.byteLength(encoded)>PROJECT_PACKAGE_MAX_BYTES)deny('PROJECT_RELEASE_LIMIT');
 const m=pkg.manifest;
 if(!exact(m,['schema','scope','plan'])||m.schema!=='eternyx-project-release-review-v1'||!exact(m.scope,['actor','tenant'])||!id(m.scope.actor)||!id(m.scope.tenant))invalid();
 const plan=compileProjectRelease(requestFrom(m.plan));
 if(!same(plan,m.plan)||hash(m)!==pkg.reviewHash||!same(pkg.patch,plan.patch))deny('PROJECT_PACKAGE_SOURCE_MISMATCH');
 const ev=pkg.receipt?.evidence;
 const expected=plan.before.filter(f=>js(f.path)||json(f.path));
 if(!exact(ev,['checks','unchanged','changed','gate'])||!Array.isArray(ev.checks)||ev.checks.length!==expected.length||ev.unchanged!==true||ev.changed!==true||ev.gate!==true||plan.regression.some(c=>!c.after)||plan.addedUnresolved.length)deny('PROJECT_PACKAGE_EVIDENCE_MISMATCH');
 for(let i=0;i<expected.length;i++){
  const f=expected[i],c=ev.checks[i],after=plan.after.find(x=>x.path===f.path);
  if(!exact(c,['path','kind','before','after'])||c.path!==f.path||c.kind!==(js(f.path)?'node-module-syntax':'json-parse')||typeof c.before!=='boolean'||c.after!==true||f.content===after.content&&c.before!==c.after)deny('PROJECT_PACKAGE_EVIDENCE_MISMATCH');
  if(json(f.path)){const cache=new Map();if(c.before!==syntax(f,cache)||c.after!==syntax(after,cache))deny('PROJECT_PACKAGE_EVIDENCE_MISMATCH');}
 }
 if(!same(pkg.receipt,receiptFor(plan,pkg.reviewHash,ev)))deny('PROJECT_PACKAGE_EVIDENCE_MISMATCH');
 const {packageHash,...body}=pkg;if(hash(body)!==packageHash)deny('PROJECT_PACKAGE_DIGEST_MISMATCH');
 return {state:'evidence_consistent',packageHash,reviewHash:pkg.reviewHash,resultHash:pkg.receipt.resultHash,syntaxReexecuted:false,historicalExecutionAuthenticated:false};
}
export function replayProjectReleasePackage(pkg,confirmation){
 verifyProjectReleasePackage(pkg);
 if(confirmation!=='REPLAY '+pkg.packageHash)deny('PROJECT_APPROVAL_REQUIRED');
 const p=structuredClone(pkg),engine=createProjectReleaseEngine({mode:'local-rehearsal',scope:p.manifest.scope});
 const scope=p.manifest.scope,r=engine.prepare(scope,requestFrom(p.manifest.plan));
 if(r.reviewHash!==p.reviewHash)deny('PROJECT_PACKAGE_SOURCE_MISMATCH');
 const done=engine.execute(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
 if(done.state!=='completed'||!same(done.result,p.receipt))deny('PROJECT_PACKAGE_REPLAY_MISMATCH');
 return {state:'reproduced',packageHash:p.packageHash,receipt:done.result,externalActions:false};
}
