import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {executeMission,validateMission,verifyLocalReceipt,createMissionRuntime} from '../src/core.mjs';
import {createGraphSession} from '../src/graph.mjs';import {createPlanner} from '../src/planner.mjs';import {startLocalWeb} from '../src/local-web.mjs';import {taskSummary} from '../web/presentation.js';
const t=(tool,input,id='t1')=>({id,tool,input});
const m=task=>({objective:'Synthetic local data analysis',tasks:[task]});
const owner={actor:'a',tenant:'local',resource:'local-compute'};
const cases=[
 [t('math.summary',{values:[-5,12,25,8,8]}),{count:5,sum:48,min:-5,max:25}],
 [t('text.find',{text:'aaaa Aaa 😀😀',query:'aa'}),{count:3}],
 [t('data.columnTotals',{rows:[[12,25],[8,5],[-1,2]]}),{rowCount:3,totals:[19,32]}]
];
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('three advanced tools run through Sentinel with verified exact outputs',()=>{
 for(const [task,expected] of cases){const r=executeMission(m(task));assert.deepEqual(r.receipts[0].output,expected);assert.equal(r.receipts[0].status,'verified');assert.ok(verifyLocalReceipt(task,r.receipts[0]));}
});
test('numeric edge values and empty text are handled',()=>{
 assert.deepEqual(executeMission(m(t('math.summary',{values:Array(1000).fill(1e9)}))).receipts[0].output,{count:1000,sum:1e12,min:1e9,max:1e9});
 assert.deepEqual(executeMission(m(t('text.find',{text:'',query:'x'}))).receipts[0].output,{count:0});
 assert.deepEqual(executeMission(m(t('text.find',{text:'😀😀😀',query:'😀😀'}))).receipts[0].output,{count:1});
});
test('invalid, sparse, oversized and nonrectangular inputs denied',()=>{
 for(const task of [t('math.summary',{values:[]}),t('math.summary',{values:[1.1]}),t('math.sum',{values:Array(2)}),t('math.summary',{values:Array(2)}),t('text.find',{text:'abc',query:''}),t('text.find',{text:'abc',query:'x'.repeat(257)}),t('text.find',{text:'\ud800',query:'x'}),t('data.columnTotals',{rows:[[1],[2,3]]}),t('data.columnTotals',{rows:[]}),t('data.columnTotals',{rows:Array(2)}),t('data.columnTotals',{rows:[Array(2)]}),t('data.columnTotals',{rows:[Array(21).fill(1)]}),t('data.columnTotals',{rows:Array(101).fill([1])}),t('math.summary',{values:[1],extra:true})])assert.throws(()=>validateMission(m(task)),/INVALID_INPUT/);
});
test('recomputed digest alone cannot validate forged results',()=>{
 for(const [task] of cases){const r=executeMission(m(task)).receipts[0];const wrong=task.tool==='math.summary'?{...r.output,min:0}:task.tool==='text.find'?{count:999}:{...r.output,totals:[0,0]};assert.equal(verifyLocalReceipt(task,{...r,output:wrong,outputHash:digest(wrong)}),false);}
});
test('grant bound to exact advanced inputs and consumed once',()=>{
 const runtime=createMissionRuntime(),manifest=m(cases[2][0]),grant=runtime.approve(owner,manifest);const changed=structuredClone(manifest);changed.tasks[0].input.rows[0][0]=99;
 assert.throws(()=>runtime.execute(owner,grant.grantId,changed),/MISSION_MISMATCH/);assert.equal(runtime.execute(owner,grant.grantId,manifest).status,'completed');assert.throws(()=>runtime.execute(owner,grant.grantId,manifest),/GRANT_INACTIVE/);
});
test('parallel graph workers verify all new tools',async()=>{
 const g={objective:'Synthetic analysis',tasks:cases.map(([task],i)=>({...task,id:'t'+i,dependsOn:[]}))};
 const s=createGraphSession(g,{context:owner,maxParallel:2});s.approve(s.snapshot().reviewHash);const r=await s.execute();assert.equal(r.state,'completed');assert.deepEqual(r.tasks.map(x=>x.receipt.output),cases.map(x=>x[1]));
});
test('planner proposes new tools but does not execute',async()=>{
 const planner=createPlanner({generate:async ({system})=>{assert.match(system,/data\.columnTotals/);return JSON.stringify({status:'planned',tasks:[cases[2][0]]});}});
 const r=await planner.plan('Total the columns');assert.equal(r.executed,false);assert.equal(r.status,'awaiting_review');
});
test('browser API exposes new tools and still requires review',async t=>{
 const web=await startLocalWeb({port:0});t.after(()=>web.close());const s=await(await fetch(web.origin+'/api/session')).json();assert.equal(s.tools.length,5);
 const page=await(await fetch(web.origin)).text();for(const [task] of cases){assert.ok(page.includes('value="'+task.tool+'"'));assert.ok(taskSummary(task).detail);}
 const post=(path,body)=>fetch(web.origin+path,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':s.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const r=await(await post('/api/review',m(cases[2][0]))).json();const a={reviewId:r.reviewId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash};
 assert.equal((await post('/api/execute',{...a,confirmation:'no'})).status,403);assert.deepEqual((await(await post('/api/execute',a)).json()).result.receipts[0].output,cases[2][1]);
});
