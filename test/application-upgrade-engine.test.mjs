import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compileApplicationUpgrade,createApplicationUpgradeEngine,verifyApplicationUpgradePackage,replayApplicationUpgradePackage} from '../src/schema-migration-engine.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createApplicationUpgradeEngine({mode:'local-rehearsal',scope,...opts});
function request(eventId='chain'){
 const schema={title:'Projects',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]},{name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'progress',type:'integer',min:0,max:100}]}]};
 const second=structuredClone(schema);second.entities[1].fields.push({name:'active',type:'boolean'});
 const third=structuredClone(second);third.entities[0].fields[0].maxBytes=120;third.entities[1].fields.push({name:'backup',type:'reference',target:'projects'});
 return {eventId,applicationId:'tracker',baseVersion:7,before:{schema,records:[{entity:'projects',id:'p1',values:{title:'A & B'}},{entity:'tasks',id:'t1',values:{project:'p1',progress:25}}]},steps:[{fromVersion:7,toVersion:8,afterSchema:second,defaults:[{entity:'tasks',field:'active',value:true}]},{fromVersion:8,toVersion:9,afterSchema:third,defaults:[{entity:'tasks',field:'backup',value:'p1'}]}]};
}
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const exportReq=r=>({...approve(r),confirmation:'EXPORT '+r.reviewHash});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function complete(){const a=make(),r=a.prepare(scope,request()),done=a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);return {a,r,done,pkg:a.exportPackage(scope,exportReq(r))};}
test('versions are contiguous and linked to immutable baseline and prior digests',()=>{
 const p=compileApplicationUpgrade(request());
 assert.equal(p.links[0].parentHash,p.anchorHash);assert.equal(p.links[1].parentHash,p.links[0].versionHash);assert.equal(p.targetHash,p.links[1].versionHash);assert.equal(p.targetVersion,9);
 assert.deepEqual(p.links[1].compatibility,{classification:'additive-or-widening',addedFields:1,widenedFields:1,preservedRecords:2});
 assert.deepEqual(p.links[1].migration.after.records[1].values,{project:'p1',progress:25,active:true,backup:'p1'});
});
test('real multi-version atomic rollback and commit preserve rows and foreign keys',()=>{
 const {done}=complete(),e=done.result;
 assert.deepEqual(e.baseline,e.rolledBack);assert.equal(e.baseline.version,7);
 assert.deepEqual(e.trial,e.committed);assert.deepEqual(e.committed.map(x=>x.version),[8,9]);
 assert.deepEqual(e.reopened,e.committed[1]);assert.equal(e.reopened.records,2);assert.equal(e.reopened.foreignKeyViolations,0);
 assert.equal(e.checks.length,7);assert.equal(e.atomicCommitVerified,true);
});
test('gaps, duplicate versions, excess steps and unsupported later changes reject entire plan',()=>{
 for(const mutate of [q=>q.steps[1].fromVersion=7,q=>q.steps[1].toVersion=10,q=>q.steps[0].toVersion=7,q=>q.steps.push(...q.steps),q=>q.steps[1].afterSchema.entities[1].fields.splice(1,1),q=>q.steps[1].defaults[0].value='missing']){
  const q=request();mutate(q);assert.throws(()=>compileApplicationUpgrade(q));
 }
});
test('approval, scope, expiry, event identity and detached plan',()=>{
 let time=1;const a=make({clock:()=>time}),q=request(),r=a.prepare(scope,q);
 q.steps[0].defaults[0].value=false;r.manifest.plan.targetHash='bad';
 assert.throws(()=>a.prepare(scope,q),/MIGRATION_EVENT_CONFLICT/);
 assert.throws(()=>a.execute({actor:'other',tenant:'local'},approve(r)),/MIGRATION_SCOPE_DENIED/);
 assert.throws(()=>a.exportPackage(scope,exportReq(r)),/APP_PACKAGE_NOT_READY/);
 const original=a.prepare(scope,request());assert.throws(()=>a.execute(scope,{...approve(original),confirmation:'wrong'}),/MIGRATION_APPROVAL_REQUIRED/);
 time+=300000;assert.throws(()=>a.execute(scope,approve(original)),/MIGRATION_RUN_INACTIVE/);
});
test('deterministic upgrade package round trip and explicitly approved fresh replay',()=>{
 const {a,r,pkg}=complete();assert.deepEqual(pkg,a.exportPackage(scope,exportReq(r)));
 assert.equal(verifyApplicationUpgradePackage(JSON.parse(JSON.stringify(pkg))).historicalExecutionAuthenticated,false);
 assert.throws(()=>replayApplicationUpgradePackage(pkg,'yes'),/APP_PACKAGE_APPROVAL_REQUIRED/);
 assert.deepEqual(replayApplicationUpgradePackage(pkg,'REPLAY '+pkg.packageHash).receipt,pkg.receipt);
 assert.throws(()=>a.execute(scope,approve(r)),/MIGRATION_RUN_INACTIVE/);
});
test('tampered version history, artifacts and fabricated rollback digests fail even when rehashed',()=>{
 const {pkg}=complete();
 for(const mutate of [p=>p.manifest.plan.links[1].parentHash='0'.repeat(64),p=>p.files[0].name='../upgrade.json',p=>p.files[1].content+='changed',p=>p.receipt.rolledBack.version=8,p=>p.receipt.checks[0].sha256='0'.repeat(64)]){
  const p=structuredClone(pkg);mutate(p);const {resultHash,...receipt}=p.receipt;p.receipt.resultHash=hash(receipt);const {packageHash,...body}=p;p.packageHash=hash(body);
  assert.throws(()=>verifyApplicationUpgradePackage(p));
 }
});
