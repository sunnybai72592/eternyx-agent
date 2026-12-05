import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runReviewedTerminal} from '../src/reviewed-session-terminal.mjs';
const context={actor:'actor',tenant:'tenant',resource:'local-compute'};
const adapter={generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]})};
async function run(overrides={}){const output=[],prompts=[];const code=await runReviewedTerminal({adapter,context,request:{objective:'sum 2 and 3',evidenceIds:[]},interactive:true,ask:async p=>{prompts.push(p);return p},write:v=>output.push(v),...overrides});return {code,output,prompts}}
test('noninteractive denied before planning',async()=>assert.equal((await run({interactive:false,adapter:{generate:()=>{throw Error('unexpected')}}})).code,2));
test('exact approval prompt',async()=>{const r=await run();assert.match(r.prompts[0],/^APPROVE [a-f0-9]{64}$/)});
test('declined approval stops execution',async()=>{const r=await run({ask:async()=>''});assert.equal(r.code,3);assert.equal(r.output.length,1)});
test('real execution without export',async()=>{const r=await run();assert.equal(r.code,0);assert.equal(JSON.parse(r.output[1]).result.execution.receipts[0].output.sum,5);assert.equal(r.prompts.length,1)});
test('unsupported objective no approval',async()=>{const r=await run({adapter:{generate:async()=>JSON.stringify({status:'unsupported',reason:'no'})}});assert.equal(r.code,1);assert.equal(r.prompts.length,0)});
test('invalid model sanitized failure',async()=>{const r=await run({adapter:{generate:async()=>{throw Error('private')}}});assert.equal(r.code,1);assert.equal(r.output[0],'{"error":"MISSION_WORKFLOW_FAILED"}')});
test('terminal controls escaped',async()=>{const r=await run({request:{objective:'sum 2 and 3\u009b',evidenceIds:[]}});assert.ok(r.output.every(x=>!x.includes('\u009b')));assert.ok(r.output[0].includes('\\u009b'))});
async function temp(fn){const d=mkdtempSync(join(tmpdir(),'eternyx-terminal-'));try{await fn(join(d,'record.json'))}finally{rmSync(d,{recursive:true,force:true})}}
test('separate publication prompt and actual file',()=>temp(async destination=>{const r=await run({destination});assert.equal(r.code,0);assert.match(r.prompts[1],/^EXPORT /);assert.equal(JSON.parse(r.output[2]).destination,destination);assert.ok(existsSync(destination))}));
test('declined publication leaves no file',()=>temp(async destination=>{const r=await run({destination,ask:async p=>p.startsWith('APPROVE ')?p:''});assert.equal(r.code,3);assert.equal(existsSync(destination),false)}));
test('existing publication cannot be overwritten',()=>temp(async destination=>{assert.equal((await run({destination})).code,0);assert.equal((await run({destination})).code,1)}));
