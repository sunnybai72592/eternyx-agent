import test from 'node:test';
import assert from 'node:assert/strict';
import { executeMission, validateMission } from '../src/core.mjs';
const m = (tasks = [{id:'a',tool:'math.sum',input:{values:[1,2]}}]) => ({objective:'test objective',tasks});
const t = (tool,input,id='a') => ({id,tool,input});
test('executes two real tools and returns verified receipts',()=>{
 const r=executeMission(m([t('math.sum',{values:[12,25,8]}),t('text.stats',{text:'hello world\n🙂'},'b')]));
 assert.equal(r.status,'completed'); assert.equal(r.costUsd,0); assert.equal(r.receipts.length,2);
 assert.deepEqual(r.receipts[0].output,{sum:45}); assert.deepEqual(r.receipts[1].output,{characters:13,words:3,lines:2});
 for(const receipt of r.receipts){assert.equal(receipt.status,'verified');assert.match(receipt.outputHash,/^[a-f0-9]{64}$/);}
});
test('unknown tool denied',()=>assert.throws(()=>executeMission(m([t('shell.exec',{})])),/TOOL_DENIED/));
test('prototype-like names denied',()=>assert.throws(()=>executeMission(m([t('constructor',{})])),/TOOL_DENIED/));
test('manifest cannot grant itself permissions',()=>assert.throws(()=>validateMission({...m(),allowed:['shell.exec']}),/INVALID_MISSION/));
test('task cannot add arbitrary fields',()=>assert.throws(()=>validateMission(m([{...t('math.sum',{values:[1]}),command:'anything'}])),/INVALID_TASK/));
test('duplicate task IDs denied',()=>assert.throws(()=>validateMission(m([t('math.sum',{values:[1]}),t('math.sum',{values:[2]})])),/INVALID_TASK/));
test('empty or over-limit mission denied',()=>{assert.throws(()=>validateMission(m([])),/INVALID_MISSION/);assert.throws(()=>validateMission(m(Array.from({length:9},(_,i)=>t('math.sum',{values:[]},String(i))))),/INVALID_MISSION/);});
test('bad numeric inputs denied',()=>{for(const x of [Infinity,NaN,1.2,1e10,'1'])assert.throws(()=>validateMission(m([t('math.sum',{values:[x]})])),/INVALID_INPUT/);});
test('unknown input fields denied',()=>assert.throws(()=>validateMission(m([t('math.sum',{values:[1],extra:true})])),/INVALID_INPUT/));
test('oversized text denied',()=>assert.throws(()=>validateMission(m([t('text.stats',{text:'x'.repeat(20001)})])),/INVALID_INPUT/));
test('empty text and negative integers work',()=>{assert.deepEqual(executeMission(m([t('text.stats',{text:''})])).receipts[0].output,{characters:0,words:0,lines:0});assert.deepEqual(executeMission(m([t('math.sum',{values:[-3,1]})])).receipts[0].output,{sum:-2});});
test('all tasks validated before execution',()=>assert.throws(()=>executeMission(m([t('math.sum',{values:[1]}),t('payments.send',{},'b')])),/TOOL_DENIED/));
test('newline variants verified',()=>assert.equal(executeMission(m([t('text.stats',{text:'a\r\nb\rc\n'})])).receipts[0].output.lines,4));
