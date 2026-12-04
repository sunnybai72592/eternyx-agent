import test from 'node:test';import assert from 'node:assert/strict';import {startLocalWeb} from '../src/local-web.mjs';
const now=1800000000,issuer='https://devnstkszrtftfvcunwo.supabase.co/auth/v1';
const a='10000000-0000-0000-0000-000000000001',b='10000000-0000-0000-0000-000000000002',sid='20000000-0000-0000-0000-000000000001';
const seg=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const jwt=sub=>seg({alg:'ES256'})+'.'+seg({iss:issuer,aud:'authenticated',role:'authenticated',sub,session_id:sid,is_anonymous:false,iat:now-10,exp:now+300})+'.c2ln';
const json=v=>new Response(JSON.stringify(v),{headers:{'content-type':'application/json'}});
async function fixture(t,opts={}){
 const calls=[];let clock=now*1000;
 const authOptions={enabled:true,publishableKey:'sb_publishable_synthetic_test_key',clock:()=>clock,fetchImpl:async(url,o)=>{
  calls.push(url);
  if(url.endsWith('/user'))return json({id:JSON.parse(Buffer.from(o.headers.authorization.split('.')[1],'base64url')).sub,is_anonymous:false,email_confirmed_at:'2026-01-01T00:00:00Z'});
  if(url.endsWith('/logout?scope=local'))return new Response(null,{status:204});
  const body=JSON.parse(o.body);
  if(body.password==='invalid')return new Response(null,{status:401});
  const sub=body.email==='b@example.test'||body.refresh_token==='refresh_b'?b:a;
  return json({token_type:'bearer',access_token:jwt(sub),refresh_token:sub===b?'refresh_b':'refresh_a'});
 }};
 const web=await startLocalWeb({port:0,clock:()=>clock,accountOptions:authOptions,...opts});t.after(()=>web.close());
 const session=await(await fetch(web.origin+'/api/session')).json();
 const post=(route,body,headers={})=>fetch(web.origin+route,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':session.token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 const open=async()=>(await(await post('/api/account/open',{})).json()).previewId;
 const sign=(previewId,email='a@example.test',password='synthetic')=>post('/api/account/sign-in',{previewId,email,password});
 return {web,session,post,open,sign,calls,advance:ms=>clock+=ms};
}
test('default workspace does not serve or enable account preview',async t=>{
 const {web,post}=await fixture(t,{accountOptions:null});assert.equal((await fetch(web.origin+'/account')).status,404);assert.equal((await post('/api/account/open',{})).status,503);
});
test('isolated preview refuses model or memory integration',async()=>{
 await assert.rejects(startLocalWeb({accountOptions:{enabled:true},modelAdapter:{}}),/ISOLATION/);
});
test('account-only mode serves own page and denies all workspace actions',async t=>{
 const {web,session,post}=await fixture(t);assert.equal(session.accountPreview,true);assert.deepEqual(session.tools,[]);
 assert.match(await(await fetch(web.origin)).text(),/Account preview/);
 for(const path of ['/app.js','/history.js','/presentation.js'])assert.equal((await fetch(web.origin+path)).status,404);
 for(const path of ['/api/plan','/api/review','/api/execute','/api/memory/list'])assert.equal((await post(path,{})).status,403);
});
test('two previews independently verify refresh and logout without returning credentials',async t=>{
 const {open,sign,post}=await fixture(t);const x=await open(),y=await open();assert.notEqual(x,y);
 assert.equal((await post('/api/account/status',{previewId:x})).status,403);
 for(const [id,email] of [[x,'a@example.test'],[y,'b@example.test']]){
  const r=await sign(id,email);assert.equal(r.status,200);assert.deepEqual(await r.json(),{state:'signed_in',expiresAt:now+300});
 }
 assert.equal((await post('/api/account/refresh',{previewId:y})).status,200);
 assert.deepEqual(await(await post('/api/account/sign-out',{previewId:x})).json(),{state:'signed_out',remote:'accepted'});
 assert.equal((await post('/api/account/status',{previewId:x})).status,403);
 assert.equal((await post('/api/account/status',{previewId:y})).status,200);
});
test('wrong origin, token, guessed preview and unexpected fields denied',async t=>{
 const {open,sign,post,calls}=await fixture(t);const x=await open();
 assert.equal((await post('/api/account/sign-in',{previewId:x,email:'a@example.test',password:'synthetic'},{Origin:'https://evil.test'})).status,403);
 assert.equal((await post('/api/account/open',{}, {'X-Eternyx-Token':'bad'})).status,403);
 assert.equal((await sign('f'.repeat(64))).status,403);
 assert.equal((await post('/api/account/sign-in',{previewId:x,email:'a@example.test',password:'synthetic',ownerId:b})).status,403);assert.equal(calls.length,0);
});
test('preview cap, sign-in attempt cap and expiry fail closed',async t=>{
 const {open,sign,post,calls,advance}=await fixture(t);const id=await open();
 for(let i=0;i<4;i++)assert.equal((await sign(id,'a@example.test','invalid')).status,403);assert.equal(calls.length,3);
 for(let i=0;i<7;i++)await open();
 assert.equal((await post('/api/account/open',{})).status,429);
 advance(900000);assert.equal((await sign(id)).status,403);assert.equal((await post('/api/account/open',{})).status,200);
});
