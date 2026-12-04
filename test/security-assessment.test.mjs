import test from 'node:test';import assert from 'node:assert/strict';
import {createSecurityAssessment,verifySecurityReport} from '../src/security-assessment.mjs';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
const good={assetId:'synthetic-web',transport:'https',headers:{'strict-transport-security':'max-age=31536000; includeSubDomains','x-content-type-options':'nosniff','referrer-policy':'strict-origin-when-cross-origin'},controls:{cspPresent:true,adminMfa:true,authorizationIsolationTested:true,secretsRedacted:true,restoreTested:true}};
const make=(snapshot=good,opts={})=>createSecurityAssessment({mode:'offline-review',snapshot,...opts});
const run=(s=good)=>{const a=make(s);return a.assess('APPROVE '+a.review().reviewHash);};
test('default lock and strict schema refuse active targets and unexpected evidence',()=>{
 assert.throws(()=>createSecurityAssessment({snapshot:good}),/LOCKED/);
 for(const snapshot of [{...good,url:'https://example.test'},{...good,assetId:'https://example.test'},{...good,transport:true},{...good,headers:{authorization:'secret'}},{...good,headers:{'x-content-type-options':'nosniff\r\nbad'}},{...good,controls:{adminMfa:'true'}}])assert.throws(()=>make(snapshot),/INVALID_/);
});
test('complete passing baseline is never a security certificate',()=>{
 const r=run();assert.equal(r.checks.length,9);assert.deepEqual(r.counts,{meets_baseline:9,gap:0,unknown:0,not_applicable:0});assert.equal(r.conclusion,'no_gaps_in_checked_baseline');assert.equal(r.securityCertified,false);assert.equal(r.networkUsed,false);assert.equal(r.configurationChanged,false);assert.ok(verifySecurityReport(good,r));
});
test('missing evidence is unknown, not passing or a confirmed vulnerability',()=>{
 const r=run({assetId:'test',transport:'unknown',headers:{},controls:{}});assert.equal(r.counts.unknown,9);assert.equal(r.conclusion,'incomplete_evidence');assert.ok(r.checks.every(c=>c.severity===null));
});
test('known gaps and not applicable HSTS distinguished',()=>{
 const r=run({assetId:'test',transport:'http',headers:{'x-content-type-options':null,'referrer-policy':'unsafe-url'},controls:{adminMfa:false}});
 assert.equal(r.counts.gap,4);assert.equal(r.counts.not_applicable,1);assert.equal(r.counts.unknown,4);assert.equal(r.conclusion,'gaps_reported');assert.equal(r.checks.find(c=>c.id==='identity.admin-mfa').severity,'high');
});
test('HSTS rejects short, malformed and duplicate max-age, without exposing raw values',()=>{
 for(const value of ['max-age=0','max-age=31535999','max-age=31536000; max-age=0','max-age=invalid','max-age=31536000foo',null]){
  const r=run({...good,headers:{...good.headers,'strict-transport-security':value}});
  assert.equal(r.checks.find(c=>c.id==='headers.hsts').status,'gap');
 }
 const r=run({...good,headers:{...good.headers,'strict-transport-security':'max-age=0; synthetic-private-marker'}});
 assert.ok(!JSON.stringify(r).includes('synthetic-private-marker'));
});
test('exact approval one-time, detached snapshot and replay denial',()=>{
 const s=structuredClone(good),a=make(s),r=a.review();s.controls.adminMfa=false;r.evidence.controls.adminMfa=false;
 assert.throws(()=>a.assess('APPROVE wrong'),/APPROVAL_REQUIRED/);assert.equal(a.assess('APPROVE '+r.reviewHash).counts.gap,0);assert.throws(()=>a.assess('APPROVE '+r.reviewHash),/INACTIVE/);
});
test('cancel, expiry and clock rollback deny',()=>{
 let time=100;const a=make(good,{clock:()=>time}),hash=a.review().reviewHash;time+=300000;assert.throws(()=>a.assess('APPROVE '+hash),/EXPIRED/);
 const b=make(good,{clock:()=>time});time--;assert.throws(()=>b.assess('APPROVE '+b.review().reviewHash),/EXPIRED/);
 const c=make();c.cancel();assert.throws(()=>c.assess('APPROVE '+c.review().reviewHash),/INACTIVE/);
});
test('report reproducibility detects edited findings and changed input',()=>{
 const r=run(),changed=structuredClone(r);changed.checks[0].status='gap';assert.equal(verifySecurityReport(good,changed),false);assert.equal(verifySecurityReport({...good,assetId:'other'},r),false);assert.equal(verifySecurityReport(good,r),true);
});
test('CLI review and exact digest approval operate on bounded local fixture',t=>{
 const dir=mkdtempSync(join(tmpdir(),'agent-security-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'fixture.json');writeFileSync(path,JSON.stringify(good));
 const cli=(...args)=>spawnSync(process.execPath,['src/security-assessment-cli.mjs',...args],{encoding:'utf8',timeout:5000});
 const review=cli('--review',path);assert.equal(review.status,0);const {reviewHash}=JSON.parse(review.stdout);
 const done=cli('--assess',path,reviewHash);assert.equal(done.status,0);assert.ok(verifySecurityReport(good,JSON.parse(done.stdout)));
 writeFileSync(path,JSON.stringify({...good,transport:'http'}));assert.equal(cli('--assess',path,reviewHash).status,1);
 writeFileSync(path,'x'.repeat(16385));assert.equal(cli('--review',path).status,1);
});
