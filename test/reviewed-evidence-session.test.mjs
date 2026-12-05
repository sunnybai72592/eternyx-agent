import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createEvidenceSession} from '../src/reviewed-evidence-session.mjs';
import {runEvidenceCli} from '../src/reviewed-evidence-operator.mjs';
const context={actor:'actor',tenant:'tenant',resource:'local-compute'};
const make=()=>createEvidenceSession({context,adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'sum',tool:'math.sum',input:{values:[2,3]}}]})}});
const prepare=s=>s.prepare({objective:'sum 2 and 3',evidenceIds:[]});
async function complete(){const s=make();await prepare(s);s.approve(s.controls().approvalCommand);s.execute();return s}
async function files(fn){const d=mkdtempSync(join(tmpdir(),'eternyx-session-'));try{await fn(d)}finally{rmSync(d,{recursive:true,force:true})}}
test('initial controls locked',()=>{const s=make();assert.equal(s.controls().canExecute,false);assert.equal(s.controls().canExport,false)});
test('prepare exposes exact approval',async()=>{const s=make();const r=await prepare(s);assert.equal(s.controls().approvalCommand,'APPROVE '+r.review.reviewHash)});
test('incorrect approval denied',async()=>{const s=make();await prepare(s);assert.throws(()=>s.approve('approve'),/EXACT_APPROVAL_REQUIRED/)});
test('execution requires approval',async()=>{const s=make();await prepare(s);assert.throws(()=>s.execute())});
test('approval and execution transition',async()=>{const s=make();await prepare(s);s.approve(s.controls().approvalCommand);assert.equal(s.controls().canExecute,true);assert.equal(s.execute().state,'completed')});
test('export before completion denied',()=>{assert.throws(()=>make().publish({}),/MISSION_NOT_COMPLETED/)});
test('separate exact export command required',async()=>{const s=await complete();assert.throws(()=>s.publish({command:'wrong'}),/EXACT_EXPORT_REQUIRED/)});
test('real export and independent CLI verification',()=>files(async d=>{const s=await complete();const destination=join(d,'record.json');const r=s.publish({destination,command:s.controls().exportCommand});assert.equal(r.exportCount,1);assert.equal(existsSync(destination),true);assert.equal(runEvidenceCli([destination,r.review.reviewHash,'actor','tenant'],{write:()=>{},error:()=>{}}),0)}));
test('failed export does not consume quota and eight successful exports lock controls',()=>files(async d=>{const s=await complete();const command=s.controls().exportCommand;assert.throws(()=>s.publish({destination:join(d,'bad.txt'),command}));assert.equal(s.snapshot().exportCount,0);for(let i=0;i<8;i++)s.publish({destination:join(d,i+'.json'),command});assert.equal(s.controls().canExport,false);assert.throws(()=>s.publish({destination:join(d,'extra.json'),command}),/EXPORT_LIMIT/)}));
test('cancel locks approval and detached snapshots',async()=>{const s=make();const r=await prepare(s);r.review.reviewHash='bad';assert.notEqual(s.snapshot().review.reviewHash,'bad');s.cancel();assert.equal(s.controls().canApprove,false);assert.throws(()=>s.execute())});
