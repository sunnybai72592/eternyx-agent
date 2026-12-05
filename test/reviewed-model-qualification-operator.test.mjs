import test from 'node:test';
import assert from 'node:assert/strict';
import {validateQualificationReport,runQualificationCli} from '../src/reviewed-model-qualification-operator.mjs';
const report=()=>({schema:'eternyx-reviewed-model-qualification-v1',model:'fixture:local',modelDigest:'a'.repeat(64),rows:[{index:0,passed:true,executed:true},{index:1,passed:true,executed:true},{index:2,passed:true,executed:false}],passed:true,authenticityVerified:false});
async function run(args=['--confirm-offline','fixture:local'],overrides={}){const out=[],err=[];const code=await runQualificationCli(args,{env:{ETERNYX_LOCAL_MODEL:'1'},qualify:async()=>report(),write:x=>out.push(x),error:x=>err.push(x),...overrides});return {code,out,err}}
test('valid report detached',()=>{const r=report();const v=validateQualificationReport(r);v.rows[0].passed=false;assert.equal(r.rows[0].passed,true)});
test('unknown fields rejected',()=>assert.throws(()=>validateQualificationReport({...report(),extra:true})));
test('false attestation rejected',()=>assert.throws(()=>validateQualificationReport({...report(),authenticityVerified:true})));
test('unsupported execution rejected',()=>{const r=report();r.rows[2].executed=true;assert.throws(()=>validateQualificationReport(r))});
test('inconsistent outcome rejected',()=>assert.throws(()=>validateQualificationReport({...report(),passed:false})));
test('help without activation',async()=>assert.equal((await run(['--help'],{env:{}})).code,0));
test('missing offline confirmation',async()=>assert.equal((await run(['fixture:local'])).code,2));
test('disabled model',async()=>assert.equal((await run(undefined,{env:{}})).code,2));
test('successful report emitted',async()=>{const r=await run();assert.equal(r.code,0);assert.deepEqual(JSON.parse(r.out[0]),report())});
test('failure sanitized',async()=>{const r=await run(undefined,{qualify:async()=>{throw Error('private')}});assert.equal(r.code,1);assert.deepEqual(r.err,['QUALIFICATION_FAILED'])});
