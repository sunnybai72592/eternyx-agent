import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {startLocalWeb} from '../src/local-web.mjs';import {openObjectiveQueue} from '../src/objective-queue.mjs';
const mission={objective:'sample',tasks:[{id:'a',tool:'math.sum',input:{values:[2,3]}}]};
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
async function setup(t,options={}){const w=await startLocalWeb({port:0,...options});t.after(()=>w.close());const {token}=await(await fetch(w.origin+'/api/session')).json();const post=(path,body,headers={})=>fetch(w.origin+'/api/operations/'+path,{method:'POST',headers:{Origin:w.origin,'X-Eternyx-Token':token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});return {w,post};}
test('operations page and script served with existing personalization and restrictive CSP',async t=>{const {w}=await setup(t);const r=await fetch(w.origin+'/operations');assert.equal(r.status,200);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);const html=await r.text();assert.match(html,/id="personalization"/);for(const c of ['violet','blue','teal','amber','rose'])assert.ok(html.includes('value="'+c+'"'));assert.equal((await fetch(w.origin+'/operations.js')).status,200);});
test('real kernel execution via loopback API with exact approval',async t=>{const {post}=await setup(t);const c=await(await post('catalog',{})).json();assert.equal(c.capabilities.filter(x=>x.mode==='local-reviewed').length,9);const p=await(await post('prepare',{eventId:'a',capability:'compute.mission',input:mission})).json();assert.equal(p.state,'awaiting_review');assert.equal((await post('execute',{...approve(p),confirmation:'yes'})).status,400);const done=await(await post('execute',approve(p))).json();assert.equal(done.result.output.receipts[0].output.sum,5);assert.equal((await post('execute',approve(p))).status,400);});
test('origin token remote capability and disabled durable queue fail closed',async t=>{const {post}=await setup(t);assert.equal((await post('catalog',{}, {Origin:'https://example.test'})).status,403);assert.equal((await post('catalog',{}, {'X-Eternyx-Token':'bad'})).status,403);assert.equal((await post('prepare',{eventId:'a',capability:'connect.remote',input:{}})).status,400);assert.equal((await post('queue/list',{})).status,400);});
test('actual durable queue approval and worker execution via HTTP',async t=>{const dir=mkdtempSync(join(tmpdir(),'ops-'));const store=openObjectiveQueue(join(dir,'q.sqlite'),{mode:'local-rehearsal'});const {w,post}=await setup(t,{queueStore:store});t.after(async()=>{await w.close();store.close();rmSync(dir,{recursive:true,force:true});});const p=await(await post('queue/submit',{eventId:'a',priority:1,mission})).json();assert.equal(p.state,'awaiting_review');assert.equal((await(await post('queue/dispatch',{confirmation:'DISPATCH_NEXT_APPROVED'})).json()).record,null);assert.equal((await post('queue/approve',approve(p))).status,200);assert.equal((await post('queue/dispatch',{confirmation:'yes'})).status,400);const r=await(await post('queue/dispatch',{confirmation:'DISPATCH_NEXT_APPROVED'})).json();assert.equal(r.record.result.tasks[0].receipt.output.sum,5);assert.equal((await(await post('queue/list',{})).json()).records[0].state,'completed');});

test('local workspace shutdown is idempotent',async t=>{const {w}=await setup(t);const first=w.close(),second=w.close();assert.equal(first,second);await first;});

test('durable cancellation ledger is readable through the operations API',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'ops-cancel-'));const store=openObjectiveQueue(join(dir,'q.sqlite'),{mode:'local-rehearsal'});
 const {w,post}=await setup(t,{queueStore:store});t.after(async()=>{await w.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const scope=store.scope({actor:'local-operator',tenant:'local'});
 assert.deepEqual((await(await post('queue/cancellations',{})).json()).records,[]);
 const review=await(await post('queue/submit',{eventId:'cancel-me',priority:1,mission})).json();
 assert.equal(review.state,'awaiting_review');
 const approved=await(await post('queue/approve',approve(review))).json();
 assert.equal(approved.state,'approved');
 const pending=scope.dispatchNext();
 try{
  assert.equal((await post('queue/cancellations',{unexpected:true})).status,400);
  const requested=await(await post('queue/cancel',{id:review.id})).json();
  assert.equal(requested.state,'cancelled');
  const ledger=(await(await post('queue/cancellations',{})).json()).records;
  assert.equal(ledger.length,1);assert.equal(ledger[0].id,review.id);assert.equal(ledger[0].state,'acknowledged');
  assert.equal(typeof ledger[0].acknowledgedAt,'number');
 }finally{await pending;}
});

test('every example offered by the operations catalog completes after exact review', async t => {
  const { post } = await setup(t);
  const { capabilities, examples } = await (await post('catalog', {})).json();
  const enabled = capabilities.filter(item => item.mode === 'local-reviewed').map(item => item.id);
  assert.deepEqual(Object.keys(examples).sort(), enabled.sort());
  for (const capability of enabled) {
    const response = await post('prepare', {
      eventId: capability.replace('.', '-'), capability, input: examples[capability]
    });
    assert.equal(response.status, 200, capability);
    const review = await response.json();
    assert.equal(review.state, 'awaiting_review', capability);
    const record = await (await post('execute', approve(review))).json();
    assert.equal(record.state, 'completed', capability);
    assert.equal(record.result.capability, capability);
    assert.equal(record.result.externalActions, false);
  }
});

test('adaptive recommendation is advisory and preserves exact input for separate review',async t=>{
 const {post}=await setup(t);const c=await(await post('catalog',{})).json();
 for(const [id,input] of Object.entries(c.examples)){const r=await(await post('recommend',{input})).json();assert.equal(r.capability,id);assert.equal(r.state,'suggested');assert.equal(r.approved,false);assert.equal(r.executed,false);assert.equal(r.validated,false);}
 const input=c.examples['collective.review'];
 const wrong=structuredClone(input);wrong.security.assetId='other';
 assert.equal((await(await post('recommend',{input:wrong})).json()).state,'suggested');
 assert.equal((await post('prepare',{eventId:'wrong',capability:'collective.review',input:wrong})).status,400);
 for(const input of [{enterprise:{}},{...mission,approval:true},'run arbitrary commands'])assert.equal((await(await post('recommend',{input})).json()).state,'unrecognized_or_incomplete');
 assert.equal((await post('recommend',{input,approved:true})).status,400);
 assert.equal((await post('recommend',{input},{Origin:'https://example.test'})).status,403);
 const p=await(await post('prepare',{eventId:'valid',capability:'collective.review',input})).json();assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);const r=await(await post('execute',approve(p))).json();assert.equal(r.state,'completed');assert.equal(r.result.output.draftCount,10);
});
