import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startLocalWeb} from '../src/local-web.mjs';
const mission={objective:'sum',tasks:[{id:'a',tool:'math.sum',input:{values:[12,25,8]}}]};
async function fixture(t,options={}){
 const s=await startLocalWeb({port:0,...options});t.after(()=>s.close());
 const {token}=await (await fetch(s.origin+'/api/session')).json();
 const post=(path,body,overrides={})=>fetch(s.origin+path,{method:'POST',headers:{'Content-Type':'application/json','Origin':s.origin,'X-Eternyx-Token':token,...overrides},body:JSON.stringify(body)});
 const review=async()=>await (await post('/api/review',mission)).json();
 const approve=p=>({reviewId:p.reviewId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 return {s,post,review,approve};
}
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
