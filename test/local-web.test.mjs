import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startLocalWeb} from '../src/local-web.mjs';
import {openControlPlane} from '../src/control-plane.mjs';
const mission={objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[12,25,8]}}]};
async function fixture(t,options={}){
 const s=await startLocalWeb({port:0,...options});t.after(()=>s.close());
 const {token}=await (await fetch(s.origin+'/api/session')).json();
 const post=(path,body,overrides={})=>fetch(s.origin+path,{method:'POST',headers:{'Content-Type':'application/json','Origin':s.origin,'X-Eternyx-Token':token,...overrides},body:JSON.stringify(body)});
 const review=async()=>await (await post('/api/review',mission)).json();
 const approve=p=>({reviewId:p.reviewId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 return {s,post,review,approve};
}
test('workspace launcher links to seven local destinations and reuses personalization',async t=>{
 const {s}=await fixture(t);const page=await (await fetch(s.origin)).text();
 const launcher=page.match(/<section class="launcher"[^>]*>[\s\S]+?<\/section>/)?.[0];
 assert.ok(launcher);assert.ok(page.indexOf(launcher)<page.indexOf('class="hero"'));
 assert.equal((launcher.match(/class="launcher-tile"/g)??[]).length,8);
 for(const target of ['chat','conversation','manual','memory','results']){
  assert.ok(launcher.includes('href="#'+target+'"'));assert.ok(page.includes('id="'+target+'"'));
 }
 for(const route of ['/operations','/engineering']){
  assert.ok(launcher.includes('href="'+route+'"'));
  assert.equal((await fetch(s.origin+route)).status,200);
 }
 assert.match(launcher,/id="launcher-customize" type="button" aria-controls="personalization"/);
 assert.match(page,/id="personalization"/);
 const nav=page.match(/<nav class="mobile-nav"[^>]*>[\s\S]+?<\/nav>/)?.[0];
 assert.ok(nav);assert.deepEqual([...nav.matchAll(/href="(#[^"]+)"/g)].map(m=>m[1]),['#home','#chat','#quick-launch']);
 for(const route of ['/operations','/engineering']){
  const child=await (await fetch(s.origin+route)).text();
  assert.match(child,/<nav class="mobile-nav"/);
  assert.match(child,/href="\/#quick-launch"/);
 }
});
test('serves real interface and assets with restrictive CSP',async t=>{
 const {s}=await fixture(t);const r=await fetch(s.origin);assert.equal(r.status,200);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(await r.text(),/Mission control/i);
 for(const p of ['/app.js','/style.css'])assert.equal((await fetch(s.origin+p)).status,200);
 assert.equal((await fetch(s.origin+'/package.json')).status,404);
});
test('review then explicit approval runs actual engine exactly once',async t=>{
 const {post,review,approve}=await fixture(t);const p=await review();assert.equal(p.state,'awaiting_review');assert.deepEqual(p.mission,mission);
 const r=await post('/api/execute',approve(p));assert.equal(r.status,200);const done=await r.json();assert.equal(done.result.receipts[0].output.sum,45);assert.equal(done.result.receipts[0].status,'verified');assert.equal((await post('/api/execute',approve(p))).status,409);
});
test('cross-origin and invalid token denied',async t=>{
 const {post}=await fixture(t);assert.equal((await post('/api/review',mission,{Origin:'https://example.com'})).status,403);assert.equal((await post('/api/review',mission,{'X-Eternyx-Token':'bad'})).status,403);
});
test('unexpected host denied',async t=>{
 const {s}=await fixture(t);const status=await new Promise((resolve,reject)=>{http.get(s.origin+'/api/session',{headers:{Host:'evil.test'}},r=>{r.resume();resolve(r.statusCode);}).on('error',reject);});assert.equal(status,403);
});
test('approval and digest must match review',async t=>{
 const {post,review,approve}=await fixture(t);const p=await review();assert.equal((await post('/api/execute',{...approve(p),confirmation:'yes'})).status,403);assert.equal((await post('/api/execute',{...approve(p),reviewHash:'bad'})).status,409);assert.equal((await post('/api/execute',approve(p))).status,200);
});
test('mobile workspace dialogs and fixed shell script stay in the local workspace',async t=>{
 const {s}=await fixture(t);const page=await (await fetch(s.origin)).text();
 for(const id of ['workspace-drawer','workspace-settings','workspace-settings-search','workspace-pin-choice','workspace-pin-toggle','general-chat','chat-send'])assert.ok(page.includes('id="'+id+'"'));
 assert.match(page,/<dialog class="workspace-drawer workspace-dialog"/);
 assert.match(page,/<dialog class="workspace-settings workspace-dialog"/);
 const asset=await fetch(s.origin+'/workspace-shell.js');
 assert.equal(asset.status,200);assert.match(asset.headers.get('content-type'),/javascript/);
 assert.match(asset.headers.get('content-security-policy'),/script-src 'self';/);
});

test('cancel and replacement invalidate stale reviews',async t=>{
 const {post,review,approve}=await fixture(t);const a=await review(),b=await review();assert.equal((await post('/api/execute',approve(a))).status,409);assert.equal((await post('/api/cancel',{reviewId:b.reviewId,reviewHash:b.reviewHash})).status,200);assert.equal((await post('/api/execute',approve(b))).status,409);
});
test('expired review cannot execute',async t=>{
 let now=100;const {post,review,approve}=await fixture(t,{clock:()=>now});const p=await review();now+=300000;assert.equal((await post('/api/execute',approve(p))).status,409);
});
test('unknown tool and oversized body denied',async t=>{
 const {post}=await fixture(t);assert.equal((await post('/api/review',{...mission,tasks:[{id:'a',tool:'shell.exec',input:{}}]})).status,400);assert.equal((await post('/api/review',{body:'x'.repeat(66000)})).status,413);
});
test('text analysis through browser API',async t=>{
 const {post,approve}=await fixture(t);const p=await (await post('/api/review',{objective:'count words',tasks:[{id:'a',tool:'text.stats',input:{text:'two words'}}]})).json();const r=await (await post('/api/execute',approve(p))).json();assert.equal(r.result.receipts[0].output.words,2);
});

async function rawGet(origin,path,headers={}){
 return new Promise((resolve,reject)=>{
  http.get(origin+path,{headers},r=>{
   const chunks=[];r.on('data',c=>chunks.push(c));r.on('end',()=>resolve({status:r.statusCode,headers:r.headers,body:Buffer.concat(chunks).toString('utf8')}));
  }).on('error',reject);
 });
}
const navigation={'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-User':'?1'};
test('user-clicked cross-site landing opens the actual frontend with known tracking query',async t=>{
 const {s}=await fixture(t);
 for(const path of ['/','/?utm_source=chatgpt.com']){
  const r=await rawGet(s.origin,path,navigation);
  assert.equal(r.status,200);assert.match(r.body,/Mission control/i);
  assert.equal(r.headers['cross-origin-opener-policy'],'same-origin');
  assert.equal(r.headers['x-frame-options'],'DENY');
 }
});
test('direct address with tracking parameter also resolves static landing',async t=>{
 const {s}=await fixture(t);
 assert.equal((await rawGet(s.origin,'/?utm_source=chatgpt.com',{'Sec-Fetch-Site':'none'})).status,200);
 assert.equal((await rawGet(s.origin,'/?unknown=1',{'Sec-Fetch-Site':'none'})).status,404);
});
test('cross-site iframe, fetch and automatic navigation cannot load landing',async t=>{
 const {s}=await fixture(t);
 for(const headers of [{...navigation,'Sec-Fetch-Dest':'iframe'},{...navigation,'Sec-Fetch-Mode':'cors'},{...navigation,'Sec-Fetch-User':'?0'}]){
  assert.equal((await rawGet(s.origin,'/',headers)).status,403);
 }
});
test('cross-site navigation exception never exposes API or other assets',async t=>{
 const {s}=await fixture(t);
 for(const path of ['/api/session','/api/session?utm_source=chatgpt.com','/app.js','/style.css','/?unknown=1']){
  const r=await rawGet(s.origin,path,navigation);assert.equal(r.status,403);assert.deepEqual(JSON.parse(r.body),{error:'SITE_DENIED'});
 }
});
test('cross-site POST stays denied even with correct origin, token and navigation headers',async t=>{
 const {post,review,approve}=await fixture(t);const p=await review();
 assert.equal((await post('/api/execute',approve(p),navigation)).status,403);
 assert.equal((await post('/api/execute',approve(p))).status,200);
});

const sumModel={generate:async()=>JSON.stringify({status:'planned',tasks:mission.tasks})};
test('model planning disabled by default, manual tools remain available',async t=>{
 const {s,post,review,approve}=await fixture(t);
 assert.equal((await (await fetch(s.origin+'/api/session')).json()).planningEnabled,false);
 assert.equal((await post('/api/plan',{objective:'sum'})).status,503);
 assert.equal((await post('/api/execute',approve(await review()))).status,200);
});
test('model proposal uses existing explicit approval and verified execution',async t=>{
 const {s,post,approve}=await fixture(t,{modelAdapter:sumModel});
 assert.equal((await (await fetch(s.origin+'/api/session')).json()).planningEnabled,true);
 const r=await post('/api/plan',{objective:'sum'});assert.equal(r.status,200);
 const p=await r.json();assert.equal(p.executed,false);assert.equal(p.state,'awaiting_review');assert.deepEqual(p.mission,mission);
 assert.equal((await post('/api/execute',{...approve(p),confirmation:'no'})).status,403);
 const done=await (await post('/api/execute',approve(p))).json();assert.equal(done.result.receipts[0].output.sum,45);
 assert.equal((await post('/api/execute',approve(p))).status,409);
});
test('unsupported model request invalidates earlier review without execution',async t=>{
 const {post,review,approve}=await fixture(t,{modelAdapter:{generate:async()=>JSON.stringify({status:'unsupported',reason:'Not supported'})}});
 const p=await review();const r=await (await post('/api/plan',{objective:'external action'})).json();
 assert.deepEqual(r,{state:'unsupported',reason:'Not supported',executed:false});
 assert.equal((await post('/api/execute',approve(p))).status,409);
});
test('malicious or malformed model output fails closed',async t=>{
 for(const raw of ['invalid',JSON.stringify({status:'planned',tasks:[{id:'a',tool:'shell.exec',input:{}}]})]){
  const {post,review,approve}=await fixture(t,{modelAdapter:{generate:async()=>raw}});
  const p=await review();assert.equal((await post('/api/plan',{objective:'attempt'})).status,502);assert.equal((await post('/api/execute',approve(p))).status,409);
 }
});
test('planning endpoint rejects invalid token, foreign origin and unexpected input',async t=>{
 let calls=0;const {post}=await fixture(t,{modelAdapter:{generate:async()=>{calls++;return '{}';}}});
 assert.equal((await post('/api/plan',{objective:'sum'},{'X-Eternyx-Token':'bad'})).status,403);
 assert.equal((await post('/api/plan',{objective:'sum'},{Origin:'https://evil.test'})).status,403);
 assert.equal((await post('/api/plan',{objective:'sum'},navigation)).status,403);
 for(const body of [{objective:''},{objective:'x'.repeat(2001)},{objective:'sum',tool:'shell.exec'}])assert.equal((await post('/api/plan',body)).status,400);
 assert.equal(calls,0);
});
test('overlapping plan, review and execute requests fail while planning',async t=>{
 let release,entered;const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
 const {post,review,approve}=await fixture(t,{modelAdapter:{generate:async()=>{entered();await gate;return sumModel.generate();}}});
 const old=await review();const running=post('/api/plan',{objective:'sum'});await started;
 try{
  assert.equal((await post('/api/plan',{objective:'sum'})).status,409);
  assert.equal((await post('/api/review',mission)).status,409);
  assert.equal((await post('/api/execute',approve(old))).status,409);
 }finally{release();}
 const p=await (await running).json();assert.equal(p.state,'awaiting_review');assert.equal((await post('/api/execute',approve(old))).status,409);assert.equal((await post('/api/execute',approve(p))).status,200);
});
test('planning provider failure does not disclose underlying details and releases busy state',async t=>{
 let n=0;const {post}=await fixture(t,{modelAdapter:{generate:async()=>{if(n++===0)throw Error('private provider data');return sumModel.generate();}}});
 const failed=await post('/api/plan',{objective:'sum'});assert.equal(failed.status,502);assert.deepEqual(await failed.json(),{error:'MODEL_PLAN_FAILED'});
 assert.equal((await post('/api/plan',{objective:'sum'})).status,200);
});

test('premium interface serves presentation helper and exact review/receipt controls',async t=>{const {s}=await fixture(t);const page=await(await fetch(s.origin)).text();for(const id of ['theme','accent','review-summary','receipt-summary','preview','output','confirmation','execute'])assert.ok(page.includes('id="'+id+'"'));assert.match(page,/Exact mission manifest/);const asset=await fetch(s.origin+'/presentation.js');assert.equal(asset.status,200);assert.match(asset.headers.get('content-type'),/javascript/);assert.equal((await rawGet(s.origin,'/presentation.js',navigation)).status,403);});

test('profile personalization contains all five colors and memory is opt-in',async t=>{
 const {s,post}=await fixture(t);const html=await(await fetch(s.origin)).text();assert.match(html,/<summary>Profile<\/summary>/);assert.match(html,/id="personalization"/);for(const color of ['violet','blue','teal','amber','rose'])assert.ok(html.includes('value="'+color+'"'));assert.equal((await post('/api/memory/list',{})).status,503);assert.equal((await fetch(s.origin+'/history.js')).status,200);
});

test('mission progress is local, accessible, and leaves exact approval and receipt controls intact',async t=>{
 const {s}=await fixture(t);
 const page=await (await fetch(s.origin)).text();
 assert.match(page,/id="mission-steps" aria-label="Mission stages"/);
 assert.match(page,/<li aria-current="step"><a href="#manual">1\. Prepare/);
 assert.equal((page.match(/aria-current="step"/g)??[]).length,1);
 assert.match(page,/id="mission-progress-status" role="status"/);
 assert.match(page,/id="confirmation" type="checkbox" disabled/);
 assert.match(page,/id="execute" disabled/);
 assert.match(page,/Exact execution record/);
});

test('the workspace exposes one control plane status and refuses it without a control plane',async t=>{
  const plane=openControlPlane({env:{},scope:{actor:'local-operator',tenant:'local'}});
  const {s,post}=await fixture(t,{controlPlane:plane});
  const session=await (await fetch(s.origin+'/api/session')).json();
  assert.equal(session.controlPlaneEnabled,true);
  const r=await post('/api/status',{});
  assert.equal(r.status,200);
  const status=await r.json();
  assert.equal(status.schema,'eternyx-control-plane-v1');
  assert.equal(status.state,'attention');
  assert.ok(status.findings.some(f=>f.code==='CONTROL_PLANE_NO_SUBSYSTEMS_CONFIGURED'));
  assert.ok(status.subsystems.length>0);
  assert.equal((await post('/api/status',{scope:'other'})).status,400);
  const plain=await fixture(t);
  assert.equal((await plain.post('/api/status',{})).status,503);
});
