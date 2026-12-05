import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compileProjectRelease,createProjectReleaseEngine,verifyProjectReleasePackage,replayProjectReleasePackage} from '../src/project-release-engine.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createProjectReleaseEngine({mode:'local-rehearsal',scope,...opts});
function request(eventId='release'){
 return {eventId,projectId:'project',revision:3,objective:'Update count and settings',files:[
  {path:'src/app.mjs',content:"import { count } from './count.mjs';\nexport const value = count;\n"},
  {path:'src/count.mjs',content:'export const count = 1;\n'},
  {path:'src/view.mjs',content:"import './app.mjs';\nthrow new Error('must never execute');\n"},
  {path:'src/data.json',content:'{"count":1}'}
 ],changes:[{path:'src/count.mjs',content:'export const count = 2;\n'},{path:'src/data.json',content:'{"count":2}'}],assertions:[{id:'new-count',kind:'contains',path:'src/count.mjs',value:'count = 2'},{id:'json-count',kind:'json-equals',path:'src/data.json',keys:['count'],value:2}]};
}
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const exportReq=r=>({...approve(r),confirmation:'EXPORT '+r.reviewHash});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function complete(q=request()){const a=make(),r=a.prepare(scope,q),done=a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);return {a,r,done};}
test('inventory, dependency candidates and transitive impact are deterministic',()=>{
 const p=compileProjectRelease(request());
 assert.deepEqual(p.impact,['src/app.mjs','src/count.mjs','src/data.json','src/view.mjs']);
 assert.equal(p.source.entries.length,4);assert.equal(p.candidate.unresolved.length,0);
 assert.equal(p.patch.files.length,2);assert.match(p.patch.patch,/diff --git a\/src\/count.mjs/);
 assert.deepEqual(p.regression.map(x=>[x.before,x.after]),[[false,true],[false,true]]);
});
test('actual syntax checks parse but never execute source and release verified patch',()=>{
 const {a,r,done}=complete();assert.equal(done.result.release.releaseGate,'passed');
 assert.equal(done.result.projectCodeExecuted,false);assert.equal(done.result.repositoryWritten,false);
 assert.equal(done.result.evidence.checks.length,4);assert.ok(done.result.evidence.checks.every(c=>c.after));
 assert.equal(a.verify(scope,r.id,done.result),true);assert.equal(a.exportRelease(scope,exportReq(r)).patch.patchSha256,done.result.release.patchSha256);
});
test('syntax, assertion and newly unresolved imports block delivery',()=>{
 for(const mutate of [
  q=>q.changes[0].content='export const count = ;',
  q=>q.changes[1].content='{"count":9}',
  q=>q.changes[0].content="import './missing.mjs';\nexport const count = 2;"
 ]){
  const q=request();mutate(q);const {a,r,done}=complete(q);
  assert.equal(done.result.release.releaseGate,'blocked');assert.throws(()=>a.exportRelease(scope,exportReq(r)),/PROJECT_RELEASE_BLOCKED/);
 }
});
test('invalid paths, unreviewed source paths, extra fields and duplicate names deny',()=>{
 for(const mutate of [q=>q.files[0].path='../a.js',q=>q.changes[0].path='src/secret.js',q=>q.files.push({...q.files[0],path:'src/APP.mjs'}),q=>q.changes[0].command='execute',q=>q.assertions[0].value='',q=>q.assertions[1].keys=['constructor']]){
  const q=request();mutate(q);assert.throws(()=>compileProjectRelease(q),/INVALID_PROJECT_RELEASE/);
 }
});
test('scope, expiration, detached reviews and one-use authorization',()=>{
 let time=1;const a=make({clock:()=>time}),q=request(),r=a.prepare(scope,q);
 q.changes[0].content='export const count = 5;';r.manifest.plan.after[0].content='changed';
 assert.throws(()=>a.prepare(scope,q),/PROJECT_EVENT_CONFLICT/);
 assert.throws(()=>a.execute({actor:'other',tenant:'local'},approve(r)),/PROJECT_SCOPE_DENIED/);
 assert.throws(()=>a.execute(scope,{...approve(r),confirmation:'wrong'}),/PROJECT_APPROVAL_REQUIRED/);
 const done=a.execute(scope,approve(r));assert.equal(done.result.release.releaseGate,'passed');assert.throws(()=>a.execute(scope,approve(r)),/PROJECT_RUN_INACTIVE/);
 const next=a.prepare(scope,request('expiry'));time+=300000;assert.throws(()=>a.execute(scope,approve(next)),/PROJECT_RUN_INACTIVE/);
 assert.throws(()=>createProjectReleaseEngine(),/PROJECT_RELEASE_LOCKED/);
});
test('portable package consistency and explicitly approved real syntax replay',()=>{
 const {a,r,done}=complete(),pkg=a.exportRelease(scope,exportReq(r));
 assert.equal(verifyProjectReleasePackage(JSON.parse(JSON.stringify(pkg))).syntaxReexecuted,false);
 assert.throws(()=>replayProjectReleasePackage(pkg,'yes'),/PROJECT_APPROVAL_REQUIRED/);
 assert.deepEqual(replayProjectReleasePackage(pkg,'REPLAY '+pkg.packageHash).receipt,done.result);
 for(const mutate of [p=>p.patch.patch+='forged',p=>p.manifest.plan.impact=[],p=>p.receipt.release.releaseGate='blocked',p=>p.receipt.evidence.checks[0].after=false]){
  const p=structuredClone(pkg);mutate(p);const {packageHash,...body}=p;p.packageHash=hash(body);assert.throws(()=>verifyProjectReleasePackage(p));
 }
});
