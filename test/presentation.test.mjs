import test from 'node:test';import assert from 'node:assert/strict';import {resolveAppearance,validTheme,validAccent,taskSummary,receiptSummary,reportsAllVerified,receiptFreshness,demoRunFreshness,demoRunOptionLabel} from '../web/presentation.js';
test('every theme and accent resolves without arbitrary CSS values',()=>{for(const theme of ['dark','light','graphite','system'])for(const accent of ['violet','blue','teal','amber','rose']){assert.ok(validTheme(theme));assert.ok(validAccent(accent));assert.deepEqual(resolveAppearance(theme,accent,true),{theme:theme==='system'?'light':theme,accent});}});
test('system follows OS and corrupt stored preferences fall back',()=>{assert.deepEqual(resolveAppearance('system','rose',false),{theme:'dark',accent:'rose'});assert.deepEqual(resolveAppearance('unknown','url(evil)',true),{theme:'light',accent:'violet'});});
test('review summaries count values and Unicode without inventing approval',()=>{assert.deepEqual(taskSummary({id:'a',tool:'math.sum',input:{values:[1,2]}}),{title:'a · math.sum',detail:'2 integer(s) · inspect exact values below'});assert.match(taskSummary({id:'b',tool:'text.stats',input:{text:'😀a'}}).detail,/^2 characters/);});
test('receipt summary uses actual output and explicit verification status',()=>{assert.deepEqual(receiptSummary({taskId:'a',tool:'math.sum',output:{sum:45},status:'verified'}),{title:'a · math.sum',detail:'{\n  "sum": 45\n}',verified:true});assert.equal(receiptSummary({taskId:'a',tool:'math.sum',output:{sum:45},status:'failed'}).verified,false);});

test('receipts are labelled stale as soon as the inputs no longer describe them',()=>{
 assert.deepEqual(receiptFreshness(null,'a'),{state:'none',text:'No execution receipts yet.'});
 assert.deepEqual(receiptFreshness('a','a'),{state:'current',text:'Receipts below belong to the mission that was approved for these inputs.'});
 const stale=receiptFreshness('a','b');
 assert.equal(stale.state,'stale');
 assert.match(stale.text,/earlier mission/);
 assert.match(stale.text,/do not describe the current inputs/);
});

test('a saved rehearsal run is labelled latest or earlier by the newest run id',()=>{
 assert.deepEqual(demoRunFreshness(null,'new'),{state:'empty',text:'No run selected.'});
 assert.deepEqual(demoRunFreshness('old',null),{state:'unknown',text:'The newest run is not known yet. Refresh the saved jobs.'});
 assert.deepEqual(demoRunFreshness('new','new'),{state:'latest',text:'Showing the latest rehearsal run.'});
 const earlier=demoRunFreshness('old','new');
 assert.equal(earlier.state,'earlier');
 assert.match(earlier.text,/earlier run/i);
 assert.match(earlier.text,/not the latest one/);
 assert.equal(demoRunOptionLabel('new','completed','new'),'completed · new (latest run)');
 assert.equal(demoRunOptionLabel('old','completed','new'),'completed · old (earlier run)');
 assert.equal(demoRunOptionLabel('new','completed',null),'completed · new');
});

test('completion count requires the exact ordered reviewed tasks and verified server statuses',()=>{
 const mission={objective:'Calculate and summarize',tasks:[{id:'a',tool:'math.sum'},{id:'b',tool:'math.summary'}]};
 const receipts=[{taskId:'a',tool:'math.sum',status:'verified'},{taskId:'b',tool:'math.summary',status:'verified'}];
 const completed=(overrides={})=>({state:'completed',result:{status:'completed',objective:mission.objective,receipts,...overrides}});
 assert.equal(reportsAllVerified(mission,completed()),true);
 for(const response of [
  {}, {...completed(),state:'pending'},completed({status:'pending'}),completed({objective:'Different mission'}),
  completed({receipts:[]}),completed({receipts:[receipts[0]]}),completed({receipts:[...receipts].reverse()}),
  completed({receipts:[receipts[0],{...receipts[1],status:'unverified'}]}),
  completed({receipts:[receipts[0],{...receipts[1],tool:'text.find'}]})
 ])assert.equal(reportsAllVerified(mission,response),false);
});
