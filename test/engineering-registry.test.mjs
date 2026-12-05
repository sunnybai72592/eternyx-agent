import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createProjectReleaseEngine} from '../src/project-release-engine.mjs';
import {openEngineeringRegistry,verifyEngineeringCheckpoint} from '../src/engineering-registry.mjs';
const scope={actor:'operator',tenant:'local'};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function directory(t){const d=realpathSync(mkdtempSync(join(tmpdir(),'eternyx-registry-test-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;}
function open(directory,owner=scope){return openEngineeringRegistry({mode:'local-rehearsal',directory,scope:owner});}
function pkg(revision=1,from=1,to=2,eventId='event-'+revision,projectId='sample',owner=scope){
 const engine=createProjectReleaseEngine({mode:'local-rehearsal',scope:owner});
 const r=engine.prepare(owner,{eventId,projectId,revision,objective:'Update count',files:[{path:'src/data.json',content:JSON.stringify({count:from})}],changes:[{path:'src/data.json',content:JSON.stringify({count:to})}],assertions:[{id:'count',path:'src/data.json',kind:'json-equals',keys:['count'],value:to}]});
 const done=engine.execute(owner,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
 assert.equal(done.result.release.releaseGate,'passed');
 return engine.exportRelease(owner,{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
}
const publish=(db,p,expectedHead=null)=>db.publish(scope,{package:p,expectedHead,confirmation:'PUBLISH '+p.packageHash});
const checkpoint=(db,p)=>db.checkpoint(scope,{projectId:p.manifest.plan.projectId,expectedHead:p.packageHash,confirmation:'CHECKPOINT '+p.packageHash});
test('real SQLite persistence, revision lineage, history and historical comparison',t=>{
 const d=directory(t),p=pkg(),q=pkg(2,2,3);let db=open(d);
 try{
  assert.equal(publish(db,p).revision,2);assert.equal(publish(db,q,p.packageHash).revision,3);db.close();db=open(d);
  assert.equal(db.list(scope)[0].packageHash,q.packageHash);assert.equal(db.history(scope,'sample')[1].parentHash,p.packageHash);
  assert.deepEqual(db.inspect(scope,'sample',2),p);
  assert.deepEqual(db.compare(scope,'sample',2,3).changes,[{path:'src/data.json',before:'{"count":2}',after:'{"count":3}'}]);
 }finally{db.close();}
});
test('exact approval, stale head and divergent revisions fail without changing history',t=>{
 const d=directory(t),db=open(d),p=pkg();
 try{
  assert.throws(()=>db.publish(scope,{package:p,expectedHead:null,confirmation:'yes'}),/REGISTRY_APPROVAL_REQUIRED/);
  publish(db,p);
  assert.throws(()=>publish(db,p),/REGISTRY_STALE_HEAD/);
  assert.throws(()=>publish(db,pkg(2,9,3),p.packageHash),/REGISTRY_LINEAGE_MISMATCH/);
  assert.throws(()=>publish(db,pkg(3,2,4),p.packageHash),/REGISTRY_LINEAGE_MISMATCH/);
  assert.throws(()=>publish(db,pkg(2,2,3,'event-1'),p.packageHash),/REGISTRY_EVENT_CONFLICT/);
  assert.equal(db.history(scope,'sample').length,1);
 }finally{db.close();}
});
test('two open handles enforce the same durable expected head',t=>{
 const d=directory(t),a=open(d),b=open(d),p=pkg(),q=pkg(2,2,3);
 try{publish(a,p);publish(b,q,p.packageHash);assert.throws(()=>publish(a,pkg(2,2,4),p.packageHash),/REGISTRY_STALE_HEAD/);assert.equal(a.list(scope)[0].packageHash,q.packageHash);}
 finally{a.close();b.close();}
});
test('scope and default lock enforced on every open and operation',t=>{
 const d=directory(t),db=open(d),other={actor:'other',tenant:'local'};
 try{
  assert.throws(()=>openEngineeringRegistry({directory:d,scope}),/REGISTRY_LOCKED/);
  assert.throws(()=>open(d,other),/REGISTRY_SCOPE_DENIED/);
  assert.throws(()=>db.list(other),/REGISTRY_SCOPE_DENIED/);
  assert.throws(()=>publish(db,pkg(1,1,2,'foreign','sample',other)),/REGISTRY_SCOPE_DENIED/);
 }finally{db.close();}
});
test('checkpoint round trip requires fresh approval and cannot overwrite any project',t=>{
 const a=open(directory(t)),b=open(directory(t)),p=pkg(),q=pkg(2,2,3);
 try{
  publish(a,p);publish(a,q,p.packageHash);
  assert.throws(()=>checkpoint(a,p),/REGISTRY_STALE_HEAD/);
  const c=checkpoint(a,q);assert.equal(verifyEngineeringCheckpoint(c,scope).releases,2);
  assert.throws(()=>b.restore(scope,{checkpoint:c,confirmation:'yes'}),/REGISTRY_APPROVAL_REQUIRED/);
  assert.equal(b.list(scope).length,0);
  const approval={checkpoint:c,confirmation:'RESTORE '+c.checkpointHash};
  assert.equal(b.restore(scope,approval).state,'restored');assert.deepEqual(b.history(scope,'sample'),a.history(scope,'sample'));
  assert.throws(()=>b.restore(scope,approval),/REGISTRY_RESTORE_TARGET_EXISTS/);
 }finally{a.close();b.close();}
});
test('rehashed invalid checkpoint chain and tampered package fail before restoration',t=>{
 const a=open(directory(t)),b=open(directory(t)),p=pkg(),q=pkg(2,2,3);
 try{
  publish(a,p);publish(a,q,p.packageHash);const c=checkpoint(a,q);
  for(const mutate of [v=>v.packages.reverse(),v=>v.packages[0].patch.patch+='bad',v=>v.headHash='0'.repeat(64)]){
   const bad=structuredClone(c);mutate(bad);const {checkpointHash,...body}=bad;bad.checkpointHash=hash(body);
   assert.throws(()=>b.restore(scope,{checkpoint:bad,confirmation:'RESTORE '+bad.checkpointHash}));assert.equal(b.list(scope).length,0);
  }
 }finally{a.close();b.close();}
});
test('stored package corruption is detected and unrelated SQLite files are not initialized',t=>{
 const d=directory(t),a=open(d),p=pkg();publish(a,p);a.close();
 const raw=new DatabaseSync(join(d,'engineering-registry.sqlite'));raw.exec("UPDATE releases SET candidate_hash='bad'");raw.close();
 const db=open(d);try{assert.throws(()=>db.list(scope),/REGISTRY_CORRUPT/);}finally{db.close();}
 const other=directory(t),path=join(other,'engineering-registry.sqlite');
 writeFileSync(path,'',{mode:0o600});const unrelated=new DatabaseSync(path);unrelated.exec('CREATE TABLE keep_me (id INTEGER)');unrelated.close();
 assert.throws(()=>open(other),/REGISTRY_FORMAT_MISMATCH/);
 const check=new DatabaseSync(path,{readOnly:true});try{assert.equal(check.prepare("SELECT name FROM sqlite_schema WHERE name='keep_me'").get().name,'keep_me');}finally{check.close();}
});

test('publication and checkpoint restore rerun real JavaScript syntax checks without executing source',t=>{
 const engine=createProjectReleaseEngine({mode:'local-rehearsal',scope});
 const r=engine.prepare(scope,{eventId:'js-release',projectId:'javascript',revision:1,objective:'Update module',files:[{path:'src/app.mjs',content:"throw new Error('never execute');\nexport const count=1;\n"}],changes:[{path:'src/app.mjs',content:"throw new Error('never execute');\nexport const count=2;\n"}],assertions:[{id:'count',kind:'contains',path:'src/app.mjs',value:'count=2'}]});
 const done=engine.execute(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
 assert.equal(done.state,'completed',done.error);assert.equal(done.result.release.releaseGate,'passed');
 const p=engine.exportRelease(scope,{id:r.id,reviewHash:r.reviewHash,confirmation:'EXPORT '+r.reviewHash});
 const a=open(directory(t)),b=open(directory(t));
 try{
  publish(a,p);const c=checkpoint(a,p);
  b.restore(scope,{checkpoint:c,confirmation:'RESTORE '+c.checkpointHash});
  assert.deepEqual(b.inspect(scope,'javascript',2),p);
 }finally{a.close();b.close();}
});
test('bounded project capacity denies extra publication without overwriting any head',t=>{
 const db=open(directory(t));
 try{
  for(let i=0;i<8;i++)publish(db,pkg(1,1,2,'first','project-'+i));
  assert.throws(()=>publish(db,pkg(1,1,2,'first','extra')),/REGISTRY_CAPACITY/);
  assert.equal(db.list(scope).length,8);
 }finally{db.close();}
});
