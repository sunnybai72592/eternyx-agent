import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createReviewedIntake} from '../src/reviewed-mission-intake.mjs';
import {readBoundedRecord,runEvidenceCli} from '../src/reviewed-evidence-operator.mjs';
const anchor='a'.repeat(64),args=['record.json',anchor,'actor','tenant'];
function dir(fn){const d=mkdtempSync(join(tmpdir(),'eternyx-evidence-'));try{return fn(d)}finally{rmSync(d,{recursive:true,force:true})}}
function invoke(a,read=()=>'{'){const out=[],err=[];const code=runEvidenceCli(a,{read,write:x=>out.push(x),error:x=>err.push(x)});return {code,out,err}}
test('help without file access',()=>assert.equal(invoke(['--help'],()=>{throw Error('unexpected')}).code,0));
test('invalid arity and anchor',()=>{assert.equal(invoke([]).code,2);assert.equal(invoke(['x','bad','actor','tenant']).code,2)});
test('invalid scope label',()=>assert.equal(invoke(['x',anchor,'../actor','tenant']).code,2));
test('regular UTF8 file',()=>dir(d=>{const p=join(d,'a');writeFileSync(p,'{"x":"✓"}');assert.equal(readBoundedRecord(p),'{"x":"✓"}')}));
test('directory denied',()=>dir(d=>assert.throws(()=>readBoundedRecord(d))));
test('symlink denied',()=>dir(d=>{const p=join(d,'a'),l=join(d,'link');writeFileSync(p,'{}');symlinkSync(p,l);assert.throws(()=>readBoundedRecord(l))}));
test('oversized file denied',()=>dir(d=>{const p=join(d,'a');writeFileSync(p,Buffer.alloc(1048577));assert.throws(()=>readBoundedRecord(p))}));
test('invalid UTF8 denied',()=>dir(d=>{const p=join(d,'a');writeFileSync(p,Buffer.from([255]));assert.throws(()=>readBoundedRecord(p))}));
test('failure does not expose record or exception',()=>{const r=invoke(args,()=>{throw Error('secret')});assert.deepEqual(r,{code:1,out:[],err:['RECORD_VERIFICATION_FAILED']})});
test('real CLI verifies completed intake and denies wrong anchor',async()=>{const s=createReviewedIntake({context:{actor:'actor',tenant:'tenant',resource:'local-compute'},adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]})}});const r=await s.prepare({objective:'sum 2 and 3',evidenceIds:[]});s.approve(r.review.reviewHash);const result=s.execute();dir(d=>{const p=join(d,'record.json');writeFileSync(p,JSON.stringify(result));const cli=new URL('../src/reviewed-evidence-cli.mjs',import.meta.url);const run=h=>spawnSync(process.execPath,[decodeURIComponent(cli.pathname),p,h,'actor','tenant'],{encoding:'utf8',timeout:5000});const ok=run(r.review.reviewHash);assert.equal(ok.status,0,ok.stderr);assert.equal(JSON.parse(ok.stdout).consistent,true);assert.equal(run(anchor).status,1)})});
