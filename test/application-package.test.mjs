import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCrudApplicationAcceptance,verifyApplicationPackage,replayApplicationPackage} from '../src/persistent-application-acceptance.mjs';
const scope={actor:'operator',tenant:'local'},other={actor:'other',tenant:'local'};
const make=()=>createCrudApplicationAcceptance({mode:'local-rehearsal',scope});
const request=()=>({eventId:'portable',spec:{title:'Progress',template:'task-progress',items:[{id:'a',label:'Review',quantity:25}]},operations:[{operation:'update',id:'a',label:'Review',quantity:100,expectedRevision:1}]});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const exportReq=r=>({...approve(r),confirmation:'EXPORT '+r.reviewHash});
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const rehash=p=>{const {packageHash,...body}=p;p.packageHash=digest(body);return p;};
async function completed(){
 const a=make(),r=a.prepare(scope,request());const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 return {a,r,pkg:a.exportPackage(scope,exportReq(r))};
}
test('portable exact source package round-trips and reproduces real acceptance evidence',async()=>{
 const {a,r,pkg}=await completed();
 assert.deepEqual(pkg,a.exportPackage(scope,exportReq(r)));
 assert.deepEqual(pkg.files.map(x=>x.name),['server.mjs','spec.json']);
 assert.equal(pkg.files[1].content,JSON.stringify(r.manifest.plan));
 const copy=JSON.parse(JSON.stringify(pkg));
 assert.equal(verifyApplicationPackage(copy).state,'source_consistent');
 assert.equal(verifyApplicationPackage(copy).historicalExecutionAuthenticated,false);
 await assert.rejects(replayApplicationPackage(copy,'yes'),/APP_PACKAGE_APPROVAL_REQUIRED/);
 const replay=await replayApplicationPackage(copy,'REPLAY '+copy.packageHash);
 assert.equal(replay.state,'reproduced');assert.deepEqual(replay.receipt,copy.receipt);
});
test('requires completed review, exact export confirmation and matching scope',async()=>{
 const a=make(),r=a.prepare(scope,request());
 assert.throws(()=>a.exportPackage(scope,exportReq(r)),/APP_PACKAGE_NOT_READY/);
 assert.throws(()=>a.exportPackage(other,exportReq(r)),/APP_SCOPE_DENIED/);
 a.cancel(scope,r.id);assert.throws(()=>a.exportPackage(scope,exportReq(r)),/APP_PACKAGE_NOT_READY/);
 const b=await completed();assert.throws(()=>b.a.exportPackage(scope,{...exportReq(b.r),confirmation:'yes'}),/APP_PACKAGE_APPROVAL_REQUIRED/);
});
test('source substitutions, path injection, changed specs and malformed receipt denied even with a recomputed package hash',async()=>{
 const {pkg}=await completed();
 for(const mutate of [p=>p.files[0].content+='// changed',p=>p.files[0].name='../server.mjs',p=>p.files.push({name:'run-token',content:'x'}),p=>p.manifest.plan.spec.items[0].quantity=101,p=>p.receipt.checks.pop(),p=>p.receipt.externalActions=true]){
  const p=structuredClone(pkg);mutate(p);rehash(p);
  assert.throws(()=>verifyApplicationPackage(p));
 }
});
test('rehashed invented evidence is not historical proof and cannot reproduce',async()=>{
 const {pkg}=await completed();
 pkg.receipt.checks[0].sha256='0'.repeat(64);
 const {resultHash,...body}=pkg.receipt;pkg.receipt.resultHash=digest(body);rehash(pkg);
 assert.equal(verifyApplicationPackage(pkg).historicalExecutionAuthenticated,false);
 await assert.rejects(replayApplicationPackage(pkg,'REPLAY '+pkg.packageHash),/APP_PACKAGE_REPLAY_MISMATCH/);
});
