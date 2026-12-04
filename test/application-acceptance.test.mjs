import test from 'node:test';
import assert from 'node:assert/strict';
import {createApplicationAcceptance} from '../src/application-acceptance.mjs';
import {createHash} from 'node:crypto';
const scope={actor:'operator',tenant:'local'};
const make=(opts={})=>createApplicationAcceptance({mode:'local-rehearsal',scope,...opts});
const request=(eventId='one')=>({eventId,spec:{title:'Warehouse & stock',items:[{id:'a',label:'Valve',quantity:12},{id:'b',label:'Pipe',quantity:4}]}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
test('actual generated application starts and passes five HTTP checks',async()=>{
 const a=make(),r=a.prepare(scope,request());
 assert.equal(r.result,null);assert.equal(r.manifest.artifacts.length,3);
 await assert.rejects(a.execute(scope,{...approve(r),confirmation:'wrong'}),/APP_APPROVAL_REQUIRED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 assert.deepEqual(done.result.checks.map(x=>[x.method,x.path,x.status]),[['GET','/',200],['GET','/api/items',200],['GET','/missing',404],['POST','/api/items',405],['GET','/data.json',404]]);
 assert.equal(a.verify(scope,r.id,done.result),true);assert.equal(a.status(scope).active,false);
 await assert.rejects(a.execute(scope,approve(r)),/APP_RUN_INACTIVE/);
});
test('untrusted text is escaped in HTML and remains data in the JSON API',async()=>{
 const a=make(),q=request();q.spec.title='<script>&';q.spec.items=[{id:'x',label:'<img src=x onerror=alert(1)>',quantity:1}];
 const r=a.prepare(scope,q),done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const html='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>&lt;script&gt;&amp;</title></head><body><main><h1>&lt;script&gt;&amp;</h1><table><caption>Inventory items</caption><thead><tr><th scope="col">ID</th><th scope="col">Item</th><th scope="col">Quantity</th></tr></thead><tbody><tr><td>x</td><td>&lt;img src=x onerror=alert(1)&gt;</td><td>1</td></tr></tbody></table></main></body></html>';
 assert.equal(done.result.checks[0].sha256,createHash('sha256').update(html).digest('hex'));
 assert.equal(done.result.checks[1].sha256,createHash('sha256').update(JSON.stringify({items:q.spec.items})).digest('hex'));
});
test('locked by default and denies executable source, paths and invalid item data',()=>{
 assert.throws(()=>createApplicationAcceptance(),/LOCKED/);
 const a=make();
 for(const mutate of [q=>q.spec.code='process.exit()',q=>q.spec.items[0].id='../secret',q=>q.spec.items[0].quantity=-1,q=>q.spec.items.push(q.spec.items[0]),q=>q.spec.title='x'.repeat(121)]){
  const q=request();mutate(q);assert.throws(()=>a.prepare(scope,q),/INVALID_APP_SPEC/);
 }
 assert.equal(a.status(scope).retained,0);
});
test('scope, immutable reviewed inputs, event replay and forged receipts',async()=>{
 const a=make(),q=request(),r=a.prepare(scope,q);q.spec.items[0].quantity=999;r.manifest.spec.items[0].quantity=888;
 assert.throws(()=>a.prepare(scope,q),/APP_EVENT_CONFLICT/);
 assert.equal(a.prepare(scope,request()).id,r.id);
 const other={actor:'operator',tenant:'other'};
 assert.throws(()=>a.inspect(other,r.id),/APP_SCOPE_DENIED/);
 await assert.rejects(a.execute(other,approve(r)),/APP_SCOPE_DENIED/);
 const done=await a.execute(scope,approve(r));assert.equal(done.state,'completed',done.error);
 const fake=structuredClone(done.result);fake.checks[0].status=500;assert.equal(a.verify(scope,r.id,fake),false);
});
test('expiry, cancellation and bounded retained reviews',async()=>{
 let time=1000;const a=make({clock:()=>time,maxRuns:2}),r=a.prepare(scope,request()),s=a.prepare(scope,request('two'));
 a.cancel(scope,r.id);await assert.rejects(a.execute(scope,approve(r)),/APP_RUN_INACTIVE/);
 time+=300000;await assert.rejects(a.execute(scope,approve(s)),/APP_RUN_INACTIVE/);
 assert.equal(a.inspect(scope,s.id).state,'expired');assert.throws(()=>a.prepare(scope,request('three')),/APP_CAPACITY/);
});
test('running cancellation drains the application process before releasing capacity',async()=>{
 const a=make(),r=a.prepare(scope,request()),s=a.prepare(scope,request('two'));
 const pending=a.execute(scope,approve(r));assert.equal(a.cancel(scope,r.id).state,'cancelling');
 await assert.rejects(a.execute(scope,approve(s)),/APP_BUSY/);
 const done=await pending;assert.equal(done.state,'cancelled');assert.equal(done.result,null);
 assert.equal(a.status(scope).active,false);
 assert.equal((await a.execute(scope,approve(s))).state,'completed');
});
