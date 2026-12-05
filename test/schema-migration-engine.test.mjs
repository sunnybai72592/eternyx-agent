import test from 'node:test';
import assert from 'node:assert/strict';
import {compileSchemaMigration,createSchemaMigrationEngine} from '../src/schema-migration-engine.mjs';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createSchemaMigrationEngine({mode:'local-rehearsal',scope,...opts});
function request(eventId='migration'){
 const schema={title:'Projects',entities:[{name:'projects',fields:[{name:'title',type:'text',maxBytes:80}]},{name:'tasks',fields:[{name:'project',type:'reference',target:'projects'},{name:'progress',type:'integer',min:0,max:100}]}]};
 const afterSchema=structuredClone(schema);
 afterSchema.entities[0].fields[0].maxBytes=120;
 afterSchema.entities[1].fields[1].max=200;
 afterSchema.entities[1].fields.push({name:'active',type:'boolean'},{name:'backup',type:'reference',target:'projects'});
 return {eventId,before:{schema,records:[{entity:'projects',id:'p1',values:{title:"O'Brien & Co"}},{entity:'tasks',id:'t1',values:{project:'p1',progress:25}},{entity:'tasks',id:'t2',values:{project:'p1',progress:100}}]},afterSchema,defaults:[{entity:'tasks',field:'active',value:true},{entity:'tasks',field:'backup',value:'p1'}]};
}
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('actual SQLite migration rolls back and commits with exact persisted relational data',()=>{
 const a=make(),r=a.prepare(scope,request());
 assert.equal(r.state,'awaiting_review');assert.equal(r.manifest.plan.changes.length,4);
 assert.deepEqual(r.manifest.plan.after.records[1].values,{project:'p1',progress:25,active:true,backup:'p1'});
 assert.throws(()=>a.execute(scope,{...approval(r),confirmation:'wrong'}),/MIGRATION_APPROVAL_REQUIRED/);
 const done=a.execute(scope,approval(r));assert.equal(done.state,'completed',done.error);
 const e=done.result;
 assert.deepEqual(e.baseline,e.rolledBack);assert.deepEqual(e.uncommitted,e.committed);assert.deepEqual(e.committed,e.reopened);
 assert.notEqual(e.baseline.schemaHash,e.reopened.schemaHash);assert.notEqual(e.baseline.recordsHash,e.reopened.recordsHash);
 assert.equal(e.reopened.records,3);assert.equal(e.reopened.foreignKeyViolations,0);
 assert.equal(e.rollbackVerified,true);assert.equal(e.originalValuesPreserved,true);assert.equal(a.verify(scope,r.id,e),true);
 assert.throws(()=>a.execute(scope,approval(r)),/MIGRATION_RUN_INACTIVE/);
});
test('rejects destructive and unsupported changes before approval',()=>{
 for(const mutate of [q=>q.afterSchema.entities.pop(),q=>q.afterSchema.entities.reverse(),q=>q.afterSchema.entities[0].fields[0].name='renamed',q=>q.afterSchema.entities[0].fields[0].maxBytes=79,q=>q.afterSchema.entities[1].fields[1].min=1,q=>q.afterSchema.entities[1].fields[0].target='tasks',q=>q.afterSchema.entities[1].fields[1].type='text']){
  const q=request();mutate(q);assert.throws(()=>compileSchemaMigration(q),/MIGRATION_DESTRUCTIVE_OR_UNSUPPORTED/);
 }
});
test('defaults must be complete, typed and referentially valid',()=>{
 for(const mutate of [q=>q.defaults.pop(),q=>q.defaults[0].value=1,q=>q.defaults[1].value='missing',q=>q.defaults[1]=q.defaults[0],q=>q.defaults[0].sql='DROP TABLE x',q=>q.afterSchema.entities[1].fields[2].name='progress']){
  const q=request();mutate(q);assert.throws(()=>compileSchemaMigration(q),/MIGRATION_DEFAULT_REQUIRED|INVALID_SCHEMA_SPEC/);
 }
});
test('widen-only migration keeps the record digest unchanged',()=>{
 const q=request();q.afterSchema.entities[1].fields.splice(2);q.defaults=[];
 const a=make(),r=a.prepare(scope,q),done=a.execute(scope,approval(r));
 assert.equal(done.state,'completed',done.error);
 assert.equal(done.result.baseline.recordsHash,done.result.reopened.recordsHash);
 assert.notEqual(done.result.baseline.schemaHash,done.result.reopened.schemaHash);
});
test('scope, expiry, detached review, forged receipt and cancellation',()=>{
 assert.throws(()=>createSchemaMigrationEngine(),/MIGRATION_ENGINE_LOCKED/);
 let t=1;const a=make({clock:()=>t,maxRuns:3}),q=request(),r=a.prepare(scope,q);
 q.defaults[0].value=false;r.manifest.plan.defaults[0].value=false;
 assert.throws(()=>a.prepare(scope,q),/MIGRATION_EVENT_CONFLICT/);
 assert.throws(()=>a.execute({actor:'other',tenant:'local'},approval(r)),/MIGRATION_SCOPE_DENIED/);
 const done=a.execute(scope,approval(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.rollbackVerified=false;assert.equal(a.verify(scope,r.id,fake),false);
 const s=a.prepare(scope,request('cancel'));a.cancel(scope,s.id);assert.throws(()=>a.execute(scope,approval(s)),/MIGRATION_RUN_INACTIVE/);
 const e=a.prepare(scope,request('expire'));t+=300000;assert.throws(()=>a.execute(scope,approval(e)),/MIGRATION_RUN_INACTIVE/);
 assert.equal(a.inspect(scope,e.id).state,'expired');assert.throws(()=>a.prepare(scope,request('capacity')),/MIGRATION_CAPACITY/);
});
