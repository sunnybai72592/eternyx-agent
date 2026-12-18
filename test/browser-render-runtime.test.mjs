import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserRenderRuntime} from '../src/browser-render-runtime.mjs';
import {findBrowserBinary} from '../src/browser-binary.mjs';
const scope={actor:'owner',tenant:'local'};
// The browser is found on the host, not named in the test: the host may
// ship Chrome, Chromium, or the headless shell, and the test is about the
// runtime, not about the name of the binary.
const binary=findBrowserBinary();
const enabled=(process.env.GITHUB_ACTIONS==='true'||process.env.ETERNYX_BROWSER_TEST==='1')&&binary!==null;
const req=(eventId='one',width=390)=>({eventId,document:{title:'Review <script> & π',paragraphs:['Literal <img src=x onerror=alert(1)>','A'.repeat(512)],width}});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const create=(opts={})=>createBrowserRenderRuntime({mode:'local-rehearsal',scope,browserBinary:binary,...opts});
test('default lock and invalid runtime configuration',()=>{
 assert.throws(()=>createBrowserRenderRuntime(),/BROWSER_LOCKED/);
 if(process.platform==='linux'){assert.throws(()=>create({browserBinary:'chrome'}),/INVALID_CONFIG/);assert.throws(()=>create({browserBinary:'/nonexistent-eternyx-browser'}),/BINARY_DENIED/);}
});
test('review scope, strict document schema, replay and cancellation without browser launch',{skip:process.platform!=='linux'},()=>{
 const h=create({browserBinary:process.execPath}),r=h.prepare(scope,req());
 assert.throws(()=>h.prepare({actor:'other',tenant:'local'},req()),/SCOPE_DENIED/);
 for(const document of [{...req().document,url:'https://example.invalid'},{...req().document,width:999},{...req().document,paragraphs:['a\0b']},{...req().document,paragraphs:['a'.repeat(513)]}])assert.throws(()=>h.prepare(scope,{eventId:'bad',document}),/INVALID_DOCUMENT/);
 assert.deepEqual(h.prepare(scope,req()),r);assert.throws(()=>h.prepare(scope,req('one',1280)),/EVENT_CONFLICT/);
 h.cancel(scope,r.id);assert.equal(h.inspect(scope,r.id).state,'cancelled');
});
test('exact approval, expiry and capacity without browser launch',{skip:process.platform!=='linux'},async()=>{
 let t=100;const h=create({browserBinary:process.execPath,clock:()=>t,maxRuns:1}),r=h.prepare(scope,req());
 await assert.rejects(h.execute(scope,{...approve(r),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 assert.throws(()=>h.prepare(scope,req('two')),/CAPACITY/);t+=300000;await assert.rejects(h.execute(scope,approve(r)),/RUN_INACTIVE/);
});
test('actual Chrome renders reviewed text and reports wide/narrow layout evidence',{skip:!enabled,timeout:75000},async()=>{
 assert.ok(binary,'a Chromium is required for browser acceptance');
 const h=create();
 for(const width of [390,1280]){
  const r=h.prepare(scope,req('width-'+width,width)),done=await h.execute(scope,approve(r));
  assert.equal(done.state,'completed',JSON.stringify({state:done.state,error:done.error}));
  assert.equal(done.result.evidence.title,r.manifest.document.title);
  assert.deepEqual(done.result.evidence.paragraphs,r.manifest.document.paragraphs);
  assert.ok(done.result.evidence.viewportWidth>=1280);assert.equal(done.result.evidence.layoutWidth,width);assert.equal(done.result.evidence.documentWidth,width);
  assert.equal(h.verify(scope,done.id,done.result),true);
  const forged=structuredClone(done.result);forged.evidence.height++;assert.equal(h.verify(scope,done.id,forged),false);
  await assert.rejects(h.execute(scope,approve(r)),/RUN_INACTIVE/);
 }
});
test('actual browser timeout and cancellation release the slot or quarantine on uncertainty',{skip:!enabled,timeout:20000},async()=>{
 const a=create({timeoutMs:1}),r=a.prepare(scope,req()),done=await a.execute(scope,approve(r));
 assert.ok(['failed','uncertain'].includes(done.state));assert.equal(done.result,null);assert.equal(a.status(scope).active,false);
 const b=create(),v=b.prepare(scope,req()),pending=b.execute(scope,approve(v));b.cancel(scope,v.id);
 const stopped=await pending;assert.ok(['cancelled','uncertain'].includes(stopped.state));assert.equal(stopped.result,null);assert.equal(b.status(scope).active,false);
});
