import test from 'node:test';
import assert from 'node:assert/strict';
import { createMusePlanner } from '../src/muse/model-planner.mjs';
import { validatePlan } from '../src/muse/plan.mjs';

function adapterFor(reply){
 return {generate:async()=>reply};
}

test('the Muse planner turns a model answer into a closed plan',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'Add 12 and 25',
  steps:[
   {id:'s1',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[12,25]}},
   {id:'s2',kind:'respond',title:'Answer',text:'The total is 37.'}
  ]
 }))});
 const plan=await planner.propose({objective:'Add 12 and 25'});
 assert.equal(plan.objective,'Add 12 and 25');
 assert.equal(plan.steps.length,2);
 assert.equal(plan.steps[0].tool,'math.sum');
 assert.deepEqual(plan.steps[0].input,{values:[12,25]});
 assert.equal(plan.steps[1].kind,'respond');
 assert.equal(plan.steps[1].text,'The total is 37.');
 // The plan is already valid against the closed schema.
 assert.deepEqual(validatePlan(plan).steps,plan.steps);
});

test('the Muse planner reads a fenced answer and strips the fence',async()=>{
 const planner=createMusePlanner({adapter:adapterFor('```json\n{"objective":"x","steps":[{"id":"a","kind":"respond","title":"t","text":"done"}]}\n```')});
 const plan=await planner.propose({objective:'x'});
 assert.equal(plan.steps[0].kind,'respond');
 assert.equal(plan.steps[0].text,'done');
});

test('the Muse planner drops a step that names a tool this agent does not have',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'Send the email',
  steps:[
   {id:'a',kind:'tool',title:'Send',tool:'mail.send',input:{to:'a@b.c'}},
   {id:'b',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[1,2]}},
   {id:'c',kind:'respond',title:'Answer',text:'Summed.'}
  ]
 }))});
 const plan=await planner.propose({objective:'Send the email'});
 assert.deepEqual(plan.steps.map(step=>step.tool??step.kind),['math.sum','respond']);
});

test('the Muse planner drops a reply that is not the last step',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'x',
  steps:[
   {id:'a',kind:'respond',title:'t',text:'early'},
   {id:'b',kind:'tool',title:'t',tool:'math.sum',input:{values:[1]}},
   {id:'c',kind:'respond',title:'t',text:'final'}
  ]
 }))});
 const plan=await planner.propose({objective:'x'});
 assert.deepEqual(plan.steps.map(step=>step.kind),['tool','respond']);
 assert.equal(plan.steps[1].text,'final');
});

test('the Muse planner renumbers a repeated step id',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'x',
  steps:[
   {id:'same',kind:'tool',title:'t',tool:'math.sum',input:{values:[1]}},
   {id:'same',kind:'tool',title:'t',tool:'math.sum',input:{values:[2]}},
   {id:'c',kind:'respond',title:'t',text:'done'}
  ]
 }))});
 const plan=await planner.propose({objective:'x'});
 const ids=plan.steps.map(step=>step.id);
 assert.equal(new Set(ids).size,ids.length);
 assert.doesNotThrow(()=>validatePlan(plan));
});

test('the Muse planner refuses an answer that is not JSON',async()=>{
 const planner=createMusePlanner({adapter:adapterFor('I cannot help with that.')});
 await assert.rejects(()=>planner.propose({objective:'x'}),/INVALID_MODEL_JSON/);
});

test('the Muse planner refuses an answer with no steps',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({objective:'x',steps:[]}))});
 await assert.rejects(()=>planner.propose({objective:'x'}),/INVALID_MODEL_OUTPUT/);
});

test('the Muse planner refuses an empty objective',async()=>{
 const planner=createMusePlanner({adapter:adapterFor('{}')});
 await assert.rejects(()=>planner.propose({objective:'   '}),/INVALID_MUSE_OBJECTIVE/);
});

test('the Muse planner keeps an approval step with a closed shape',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'Delete the record',
  steps:[
   {id:'a',kind:'approval',title:'Confirm',question:'Delete the record?',risk:'high'},
   {id:'b',kind:'respond',title:'Answer',text:'Done.'}
  ]
 }))});
 const plan=await planner.propose({objective:'Delete the record'});
 assert.equal(plan.steps[0].kind,'approval');
 assert.equal(plan.steps[0].risk,'high');
 assert.deepEqual(Object.keys(plan.steps[0]).sort(),['id','kind','question','risk','title']);
});

test('the Muse planner refuses an adapter that cannot generate',()=>{
 assert.throws(()=>createMusePlanner({adapter:{}}),/INVALID_MUSE_PLANNER/);
 assert.throws(()=>createMusePlanner({adapter:null}),/INVALID_MUSE_PLANNER/);
});

test('the Muse planner keeps the model answer even when the reply came first',async()=>{
 const planner=createMusePlanner({adapter:adapterFor(JSON.stringify({
  objective:'x',
  steps:[
   {id:'a',kind:'respond',title:'t',text:'The total is 992.'},
   {id:'b',kind:'tool',title:'t',tool:'math.sum',input:{values:[480,512]}}
  ]
 }))});
 const plan=await planner.propose({objective:'x'});
 assert.deepEqual(plan.steps.map(step=>step.kind),['tool','respond']);
 assert.equal(plan.steps[1].text,'The total is 992.');
});
