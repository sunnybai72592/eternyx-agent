import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {reviewedCli} from '../src/reviewed-terminal-entry.mjs';
const args=['actor','tenant','sum 2 and 3'];
async function run(a=args,overrides={}){const out=[],err=[],prompts=[];let closed=0,created=0;const code=await reviewedCli(a,{env:{ETERNYX_LOCAL_MODEL:'1',ETERNYX_MODEL:'test:local'},input:{isTTY:true},output:{isTTY:true,write:x=>out.push(x)},error:{write:x=>err.push(x)},adapterFactory:()=>{created++;return {generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]})}},interfaceFactory:()=>({question:async p=>{prompts.push(p);return p.slice(5,-14)},close:()=>closed++}),...overrides});return {code,out,err,prompts,closed,created}}
test('help bypasses model',async()=>{const r=await run(['--help']);assert.equal(r.code,0);assert.equal(r.created,0)});
test('invalid arity',async()=>assert.equal((await run([])).code,2));
test('invalid actor',async()=>assert.equal((await run(['../x','tenant','sum'])).code,2));
test('bounded objective',async()=>assert.equal((await run(['actor','tenant','x'.repeat(2001)])).code,2));
test('invalid destination',async()=>assert.equal((await run([...args,'x.txt'])).code,2));
test('piped input denied',async()=>{const r=await run(args,{input:{isTTY:false}});assert.equal(r.code,2);assert.equal(r.created,0)});
test('model opt-in required',async()=>{const r=await run(args,{env:{}});assert.equal(r.code,2);assert.equal(r.created,0)});
test('adapter error sanitized',async()=>{const r=await run(args,{adapterFactory:()=>{throw Error('secret')}});assert.equal(r.code,1);assert.deepEqual(r.err,['LOCAL_WORKFLOW_FAILED\n'])});
test('interactive execution and interface cleanup',async()=>{const r=await run();assert.equal(r.code,0);assert.equal(r.closed,1);assert.equal(r.prompts.length,1)});
test('actual executable help',()=>{const r=spawnSync(process.execPath,[new URL('../src/reviewed-terminal-cli.mjs',import.meta.url).pathname,'--help'],{encoding:'utf8',timeout:5000});assert.equal(r.status,0);assert.match(r.stdout,/Usage:/)});
