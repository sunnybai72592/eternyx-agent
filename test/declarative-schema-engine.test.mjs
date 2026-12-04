import test from 'node:test';
import assert from 'node:assert/strict';
import {compileApplicationSchema,createDeclarativeSchemaEngine} from '../src/declarative-schema-engine.mjs';
const scope={actor:'operator',tenant:'local'};
const create=(opts={})=>createDeclarativeSchemaEngine({mode:'local-rehearsal',scope,...opts});
const request=(eventId='schema')=>({eventId,schema:{title:'Project tracker',entities:[
 {name:'projects',fields:[{name:'title',type:'text',maxBytes:80},{name:'active',type:'boolean'}]},
 {name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'title',type:'text',maxBytes:80},{name:'progress',type:'integer',min:0,max:100}]}
]},records:[
 {entity:'tasks',id:'task-1',values:{project:'p1',title:"Review O'Brien <design>",progress:25}},
 {entity:'projects',id:'p1',values:{title:'Build',active:true}}
]});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('real relational schema creation, constraints, restart and exact receipt',()=>{
 const a=create(),r=a.prepare(scope,request());
 assert.equal(r.result,null);assert.equal(r.manifest.plan.ddl.length,2);
 assert.match(r.manifest.plan.ddl[1],/REFERENCES "app_projects"/);
 assert.throws(()=>a.execute(scope,{...approve(r),confirmation:'yes'}),/SCHEMA_APPROVAL_REQUIRED/);
 const done=a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.deepEqual(done.result.tables,[{entity:'projects',records:1},{entity:'tasks',records:1}]);
 assert.equal(done.result.checks.length,13);
 assert.ok(done.result.checks.every(c=>c.denied));assert.equal(done.result.foreignKeyViolations,0);assert.equal(done.result.integrity,'ok');
 assert.ok(done.result.checks.some(c=>c.constraint==='restrict-delete'));
 assert.equal(a.verify(scope,r.id,done.result),true);
 assert.throws(()=>a.execute(scope,approve(r)),/SCHEMA_RUN_INACTIVE/);
});
test('invalid schema syntax, identifiers, field types and values deny',()=>{
 for(const mutate of [
  q=>q.schema.entities[0].name='projects; DROP TABLE x',
  q=>q.schema.entities[0].fields[0].name='id',
  q=>q.schema.entities[0].fields[0].type='sql',
  q=>q.schema.entities[0].fields[0].maxBytes=0,
  q=>q.schema.entities[1].fields[2].min=101,
  q=>q.records[0].values.progress=101,
  q=>q.records[1].values.active=1,
  q=>q.records[1].values.title='é'.repeat(41),
  q=>q.records[1].values.title='x\0y',
  q=>q.records[0].values.extra='unexpected',
  q=>q.schema.entities[0].fields.push(q.schema.entities[0].fields[0])
 ]){const q=request();mutate(q);assert.throws(()=>compileApplicationSchema(q),/INVALID_SCHEMA_SPEC/);}
});
test('references must resolve to an earlier entity and existing row',()=>{
 for(const mutate of [
  q=>q.schema.entities.reverse(),
  q=>q.schema.entities[1].fields[0].target='tasks',
  q=>q.records[0].values.project='missing',
  q=>q.records.pop(),
  q=>q.records.push(q.records[0])
 ]){const q=request();mutate(q);assert.throws(()=>compileApplicationSchema(q),/INVALID_SCHEMA_SPEC/);}
});
test('event replay, detached review, scope denial and forged evidence',()=>{
 const a=create(),q=request(),r=a.prepare(scope,q);
 q.records[0].values.progress=50;r.manifest.plan.ddl[0]='invalid';
 assert.throws(()=>a.prepare(scope,q),/SCHEMA_EVENT_CONFLICT/);
 assert.equal(a.prepare(scope,request()).id,r.id);
 assert.throws(()=>a.execute({actor:'other',tenant:'local'},approve(r)),/SCHEMA_SCOPE_DENIED/);
 const done=a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.checks[0].denied=false;assert.equal(a.verify(scope,r.id,fake),false);
});
test('default lock, expiry, cancellation and retained capacity',()=>{
 assert.throws(()=>createDeclarativeSchemaEngine(),/SCHEMA_ENGINE_LOCKED/);
 let t=1;const a=create({clock:()=>t,maxRuns:2}),r=a.prepare(scope,request()),s=a.prepare(scope,request('second'));
 assert.equal(a.cancel(scope,r.id).state,'cancelled');assert.throws(()=>a.execute(scope,approve(r)),/SCHEMA_RUN_INACTIVE/);
 t+=300000;assert.throws(()=>a.execute(scope,approve(s)),/SCHEMA_RUN_INACTIVE/);assert.equal(a.inspect(scope,s.id).state,'expired');
 assert.throws(()=>a.prepare(scope,request('third')),/SCHEMA_CAPACITY/);
});
