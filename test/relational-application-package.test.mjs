import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRelationalApplicationRuntime,verifyRelationalApplicationPackage,replayRelationalApplicationPackage} from '../src/relational-application-runtime.mjs';
const scope={actor:'operator',tenant:'local'};
const make=()=>createRelationalApplicationRuntime({mode:'local-rehearsal',scope});
const req=()=>({eventId:'delivery',schema:{title:'Project <tracker>',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]},{name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'done',type:'boolean'}]}]},records:[{entity:'projects',id:'p1',values:{title:'A & B'}},{entity:'tasks',id:'t1',values:{project:'p1',done:false}}],operations:[{operation:'create',entity:'tasks',id:'t2',values:{project:'p1',done:false}},{operation:'update',entity:'tasks',id:'t2',values:{project:'p1',done:true}},{operation:'delete',entity:'tasks',id:'t1'}]});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const exportReq=r=>({...approval(r),confirmation:'EXPORT '+r.reviewHash});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const rehash=p=>{const {packageHash,...body}=p;p.packageHash=hash(body);return p;};
async function done(){
 const a=make(),r=a.prepare(scope,req()),result=await a.execute(scope,approval(r));assert.equal(result.state,'completed',result.error);
 return {a,r,pkg:a.exportPackage(scope,exportReq(r))};
}
test('exact relational package exports deterministic artifacts and reproduces real receipt',async()=>{
 const {a,r,pkg}=await done();
 assert.deepEqual(pkg,a.exportPackage(scope,exportReq(r)));
 assert.deepEqual(pkg.files.map(f=>f.name),['application.json','schema.sql','preview.html']);
 assert.match(pkg.files[1].content,/REFERENCES "app_projects"/);
 assert.match(pkg.files[2].content,/Project &lt;tracker&gt;/);
 assert.match(pkg.files[2].content,/A &amp; B/);
 const copy=JSON.parse(JSON.stringify(pkg));
 const report=verifyRelationalApplicationPackage(copy);
 assert.equal(report.state,'evidence_consistent');assert.equal(report.historicalExecutionAuthenticated,false);
 await assert.rejects(replayRelationalApplicationPackage(copy,'yes'),/APP_PACKAGE_APPROVAL_REQUIRED/);
 const replay=await replayRelationalApplicationPackage(copy,'REPLAY '+copy.packageHash);
 assert.equal(replay.state,'reproduced');assert.deepEqual(replay.receipt,copy.receipt);
});
test('package export requires completed scoped run and exact approval',async()=>{
 const a=make(),r=a.prepare(scope,req());
 assert.throws(()=>a.exportPackage(scope,exportReq(r)),/APP_PACKAGE_NOT_READY/);
 assert.throws(()=>a.exportPackage({actor:'other',tenant:'local'},exportReq(r)),/RELATIONAL_SCOPE_DENIED/);
 a.cancel(scope,r.id);assert.throws(()=>a.exportPackage(scope,exportReq(r)),/APP_PACKAGE_NOT_READY/);
 const b=await done();assert.throws(()=>b.a.exportPackage(scope,{...exportReq(b.r),confirmation:'yes'}),/APP_PACKAGE_APPROVAL_REQUIRED/);
});
test('modified artifacts, runtime, plan and paths deny even after rehash',async()=>{
 const {pkg}=await done();
 for(const mutate of [p=>p.files[0].name='../application.json',p=>p.files[1].content+='DROP TABLE x;',p=>p.files[2].content+='changed',p=>p.runtime[0].sha256='0'.repeat(64),p=>p.manifest.plan.snapshots[0][0].values.title='changed',p=>p.files.push({name:'run-token',content:'secret'})]){
  const p=structuredClone(pkg);mutate(p);rehash(p);
  assert.throws(()=>verifyRelationalApplicationPackage(p));
 }
});
test('rehashed fabricated observations and ledger evidence fail consistency',async()=>{
 const {pkg}=await done();
 for(const mutate of [p=>p.receipt.checks[0].sha256='0'.repeat(64),p=>p.receipt.ledgerHash='0'.repeat(64),p=>p.receipt.foreignKeyViolations=1,p=>p.receipt.checks.reverse()]){
  const p=structuredClone(pkg);mutate(p);const {resultHash,...body}=p.receipt;p.receipt.resultHash=hash(body);rehash(p);
  assert.throws(()=>verifyRelationalApplicationPackage(p),/APP_PACKAGE_RECEIPT_INVALID/);
 }
});
