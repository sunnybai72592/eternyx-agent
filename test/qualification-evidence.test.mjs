import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sealQualification,verifyQualificationEvidence,parseQualificationEvidence,publishQualificationEvidence} from '../src/qualification-evidence.mjs';
const report=()=>({schema:'eternyx-reviewed-model-qualification-v1',model:'fixture:local',modelDigest:'a'.repeat(64),rows:[{index:0,passed:true,executed:true},{index:1,passed:true,executed:true},{index:2,passed:true,executed:false}],passed:true,authenticityVerified:false});
test('canonical order stable',()=>{const r=report();assert.equal(sealQualification(r).sha256,sealQualification(Object.fromEntries(Object.entries(r).reverse())).sha256)});
test('detached evidence',()=>{const r=report();const e=sealQualification(r);r.rows[0].passed=false;assert.equal(e.report.rows[0].passed,true)});
test('external hash required',()=>assert.throws(()=>verifyQualificationEvidence(sealQualification(report()))));
test('tampering rejected',()=>{const e=sealQualification(report());e.report.model='other:local';assert.throws(()=>verifyQualificationEvidence(e,e.sha256))});
test('bounded parser',()=>assert.throws(()=>parseQualificationEvidence('x'.repeat(16385))));
test('offline roundtrip no attestation',()=>{const e=sealQualification(report());const v=verifyQualificationEvidence(parseQualificationEvidence(JSON.stringify(e)),e.sha256);assert.equal(v.consistent,true);assert.equal(v.authenticityVerified,false)});
function temp(fn){const d=mkdtempSync(join(tmpdir(),'qualification-'));try{const evidence=sealQualification(report());fn({evidence,expectedHash:evidence.sha256,command:'EXPORT '+evidence.sha256,destination:join(d,'report.json')})}finally{rmSync(d,{recursive:true,force:true})}}
test('explicit publication consent',()=>temp(o=>{assert.throws(()=>publishQualificationEvidence({...o,command:'yes'}));assert.equal(existsSync(o.destination),false)}));
test('invalid destination denied',()=>temp(o=>assert.throws(()=>publishQualificationEvidence({...o,destination:o.destination+'.txt'}))));
test('private atomic publication',()=>temp(o=>{publishQualificationEvidence(o);assert.equal(statSync(o.destination).mode&0o777,0o600);assert.equal(verifyQualificationEvidence(JSON.parse(readFileSync(o.destination,'utf8')),o.expectedHash).consistent,true)}));
test('no overwrite',()=>temp(o=>{publishQualificationEvidence(o);const before=readFileSync(o.destination);assert.throws(()=>publishQualificationEvidence(o));assert.deepEqual(readFileSync(o.destination),before)}));
