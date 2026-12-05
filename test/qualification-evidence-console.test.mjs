import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runQualificationConsole} from '../src/qualification-evidence-console.mjs';
const report=()=>({schema:'eternyx-reviewed-model-qualification-v1',model:'fixture:local',modelDigest:'a'.repeat(64),rows:[{index:0,passed:true,executed:true},{index:1,passed:true,executed:true},{index:2,passed:true,executed:false}],passed:true,authenticityVerified:false});
const args=['qualify','--confirm-offline','fixture:local'];
async function run(a=args,overrides={}){const out=[],err=[];let calls=0;const code=await runQualificationConsole(a,{env:{ETERNYX_LOCAL_MODEL:'1'},interactive:true,ask:async p=>p,qualify:async()=>{calls++;return report()},write:x=>out.push(x),error:x=>err.push(x),...overrides});return {code,out,err,calls}}
async function temp(fn){const d=mkdtempSync(join(tmpdir(),'qualification-console-'));try{await fn(join(d,'report.json'))}finally{rmSync(d,{recursive:true,force:true})}}
test('help without model',async()=>{const r=await run(['--help']);assert.equal(r.code,0);assert.equal(r.calls,0)});
test('disabled qualification',async()=>assert.equal((await run(args,{env:{}})).code,2));
test('offline flag required',async()=>assert.equal((await run(['qualify','fixture:local'])).code,2));
test('report only',async()=>{const r=await run();assert.equal(r.code,0);assert.equal(JSON.parse(r.out[0]).report.passed,true)});
test('noninteractive export denied before inference',()=>temp(async p=>{const r=await run([...args,p],{interactive:false});assert.equal(r.code,2);assert.equal(r.calls,0)}));
test('declined export',()=>temp(async p=>{assert.equal((await run([...args,p],{ask:async()=>''})).code,3);assert.equal(existsSync(p),false)}));
test('publish and offline verify without model',()=>temp(async p=>{const r=await run([...args,p]);assert.equal(r.code,0);const v=await run(['verify',p,JSON.parse(r.out[0]).sha256],{env:{}});assert.equal(v.code,0);assert.equal(v.calls,0)}));
test('wrong digest denied',()=>temp(async p=>{await run([...args,p]);assert.equal((await run(['verify',p,'b'.repeat(64)])).code,1)}));
test('no overwrite',()=>temp(async p=>{await run([...args,p]);assert.equal((await run([...args,p])).code,1)}));
test('sanitized error',async()=>{const r=await run(args,{qualify:async()=>{throw Error('secret')}});assert.deepEqual(r.err,['QUALIFICATION_CONSOLE_FAILED'])});
