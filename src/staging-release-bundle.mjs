import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

const oid=/^[a-f0-9]{40}$/;
const migration=/^staging\/(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*\.sql$/;
const workerPath='staging/worker.mjs',workerLimit=256*1024,migrationLimit=64*1024,maxMigrations=64;
const target={worker:'eternyx-agent-private-staging',database:'eternyx-agent-private-staging-jobs',defaultPhase:'admission'};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=code=>{throw Error(code);};
export const maxStagingManifestInput=64*1024;
const env=()=>({...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'});
function git(cwd,args,maxBuffer){
 try{return execFileSync('git',['--no-replace-objects',...args],{
  cwd,env:env(),stdio:['ignore','pipe','pipe'],maxBuffer,timeout:8000,windowsHide:true
 });}catch{fail('LOCAL_GIT_OBJECT_UNAVAILABLE');}
}
function commit(cwd,revision){
 if(revision!=='HEAD'&&(typeof revision!=='string'||!oid.test(revision)))fail('EXACT_COMMIT_REQUIRED');
 const sha=git(cwd,['rev-parse','--verify',revision+'^{commit}'],4096).toString('ascii').trim();
 if(!oid.test(sha)||(revision!=='HEAD'&&revision!==sha))fail('EXACT_COMMIT_REQUIRED');
 return sha;
}
function inventory(cwd,revision){
 const bytes=git(cwd,['ls-tree','-r','-z','--full-tree',revision,'--','staging/'],128*1024);
 const entries=bytes.toString('utf8').split('\0').filter(Boolean).map(line=>{
  const m=line.match(/^([0-9]+) ([a-z]+) ([a-f0-9]{40})\t([\s\S]+)$/);
  if(!m)fail('INVALID_STAGING_TREE');
  return {mode:m[1],type:m[2],oid:m[3],path:m[4]};
 });
 const rootSql=entries.filter(x=>/^staging\/[^/]+\.sql$/i.test(x.path));
 if(!rootSql.length||rootSql.length>maxMigrations||rootSql.some(x=>!migration.test(x.path)))fail('INVALID_MIGRATION_CHAIN');
 rootSql.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 if(rootSql.some((x,i)=>Number(x.path.match(migration)[1])!==i+1))fail('INVALID_MIGRATION_CHAIN');
 const worker=entries.find(x=>x.path===workerPath);
 if(!worker)fail('STAGING_WORKER_MISSING');
 const inspect=(entry,limit)=>{
  if(entry.mode!=='100644'||entry.type!=='blob')fail('STAGING_OBJECT_NOT_REGULAR_FILE');
  const size=Number(git(cwd,['cat-file','-s',entry.oid],4096).toString('ascii').trim());
  if(!Number.isSafeInteger(size)||size<1||size>limit)fail('STAGING_OBJECT_SIZE_LIMIT');
  const data=git(cwd,['cat-file','blob',entry.oid],limit+1024);
  if(data.length!==size)fail('STAGING_OBJECT_SIZE_MISMATCH');
  return {path:entry.path,bytes:size,sha256:digest(data)};
 };
 return {worker:inspect(worker,workerLimit),migrations:rootSql.map(x=>inspect(x,migrationLimit))};
}
export function buildStagingReleaseBundle(cwd,revision='HEAD'){
 const sha=commit(cwd,revision),files=inventory(cwd,sha);
 const manifest={schema:'eternyx-staging-release-v1',revision:sha,target:{...target},...files};
 return {manifest,manifestSha256:digest(JSON.stringify(manifest))};
}
export function verifyStagingReleaseBundle(cwd,bundle,expectedHash){
 if(typeof expectedHash!=='string'||!/^[a-f0-9]{64}$/.test(expectedHash))fail('EXPECTED_RELEASE_HASH_REQUIRED');
 if(!bundle||typeof bundle!=='object'||bundle.manifestSha256!==expectedHash)fail('RELEASE_HASH_MISMATCH');
 const rebuilt=buildStagingReleaseBundle(cwd,bundle.manifest?.revision);
 if(!equal(bundle,rebuilt))fail('RELEASE_CONTENT_MISMATCH');
 return rebuilt;
}
export function planStagingReleaseUpgrade(cwd,baseline,expectedBaselineHash,revision='HEAD'){
 const current=verifyStagingReleaseBundle(cwd,baseline,expectedBaselineHash);
 const next=buildStagingReleaseBundle(cwd,revision);
 const previous=current.manifest.migrations;
 if(previous.some((entry,i)=>!equal(entry,next.manifest.migrations[i])))fail('RELEASE_MIGRATION_HISTORY_CHANGED');
 try{git(cwd,['merge-base','--is-ancestor',current.manifest.revision,next.manifest.revision],4096);}
 catch{fail('BASELINE_NOT_ANCESTOR');}
 const plan={schema:'eternyx-staging-upgrade-v1',scope:'source-only',target:{...target},baselineRevision:current.manifest.revision,baselineSha256:current.manifestSha256,
  targetRevision:next.manifest.revision,targetSha256:next.manifestSha256,worker:next.manifest.worker,workerChanged:!equal(current.manifest.worker,next.manifest.worker),
  assumedBaselineMigrations:previous.length,pendingMigrations:next.manifest.migrations.slice(previous.length),
  requiredPhase:'admission',liveDatabaseChecked:false,activationAuthorized:false};
 return {plan,planSha256:digest(JSON.stringify(plan))};
}
