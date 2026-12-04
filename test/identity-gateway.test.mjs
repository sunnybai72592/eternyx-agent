import test from 'node:test';
import assert from 'node:assert/strict';
import {createIdentityGateway} from '../src/identity-gateway.mjs';
const now=1800000000;
const a='10000000-0000-0000-0000-000000000001',b='10000000-0000-0000-0000-000000000002',sid='20000000-0000-0000-0000-000000000001';
const origin='https://devnstkszrtftfvcunwo.supabase.co/auth/v1';
const claims={iss:origin,aud:'authenticated',role:'authenticated',sub:a,session_id:sid,is_anonymous:false,iat:now-10,exp:now+300};
const seg=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const token=(c={},h={})=>'Bearer '+seg({alg:'ES256',typ:'JWT',...h})+'.'+seg({...claims,...c})+'.c2ln';
const user={id:a,is_anonymous:false,email_confirmed_at:'2026-01-01T00:00:00Z',email:'not-returned@example.test',user_metadata:{admin:true}};
const reply=(body=user,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fixture=(fetchImpl=async()=>reply(),opts={})=>createIdentityGateway({enabled:true,publishableKey:'sb_publishable_synthetic_test_key',clock:()=>now*1000,fetchImpl,...opts});
test('explicit opt-in and publishable key required',()=>{
 assert.throws(()=>createIdentityGateway(),/DISABLED/);
 for(const key of ['sb_secret_not_allowed','legacy.jwt.key','abc'])assert.throws(()=>fixture(undefined,{publishableKey:key}),/INVALID_AUTH_CONFIG/);
});
test('fixed Auth endpoint verifies original bearer, returns minimal identity only',async()=>{
 const bearer=token({user_metadata:{ownerId:b,admin:true}});
 const g=fixture(async(url,opts)=>{
  assert.equal(url,origin+'/user');assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,bearer);assert.equal(opts.headers.apikey,'sb_publishable_synthetic_test_key');return reply();
 });
 const result=await g.authenticate(bearer);
 assert.deepEqual(result,{ownerId:a,sessionId:sid,expiresAt:now+300,scope:'profile-only'});assert.ok(Object.isFrozen(result));
});
test('invalid and foreign claims rejected before any network request',async()=>{
 let calls=0;const g=fixture(async()=>{calls++;return reply();});
 for(const x of [null,'Bearer a.b.c',token({iss:'https://other.supabase.co/auth/v1'}),token({aud:'anon'}),token({role:'service_role'}),token({is_anonymous:true}),token({is_anonymous:'false'}),token({is_anonymous:undefined}),token({session_id:null}),token({sub:'no'}),token({exp:now}),token({iat:now+31}),token({exp:now+4000}),token({nbf:now+1}),token({}, {alg:'none'}),token({}, {crit:['custom']}),token()+'x'.repeat(8192)])await assert.rejects(g.authenticate(x),/^Error: AUTH_DENIED$/);
 assert.equal(calls,0);
});
test('plausible claims alone never authorize when provider rejects token',async()=>{
 for(const status of [401,403,429,500])await assert.rejects(fixture(async()=>reply({},status)).authenticate(token()),/AUTH_DENIED/);
});
test('provider user mismatch, anonymous account and unconfirmed email deny',async()=>{
 for(const u of [{...user,id:b},{...user,is_anonymous:true},{...user,is_anonymous:undefined},{...user,email_confirmed_at:null},{...user,email_confirmed_at:'bad'}])await assert.rejects(fixture(async()=>reply(u)).authenticate(token()),/AUTH_DENIED/);
});
test('malformed, oversized and non-JSON provider responses deny',async()=>{
 for(const response of [new Response('not json',{headers:{'content-type':'application/json'}}),reply({...user,pad:'x'.repeat(66000)}),new Response('{}'),reply([])])await assert.rejects(fixture(async()=>response).authenticate(token()),/AUTH_DENIED/);
});
test('provider failure does not leak bearer or underlying error',async()=>{
 await assert.rejects(fixture(async()=>{throw Error('secret '+token());}).authenticate(token()),/^Error: AUTH_DENIED$/);
});
test('token expiry during verification denies',async()=>{
 let t=now;const g=fixture(async()=>{t=now+301;return reply();},{clock:()=>t*1000});
 await assert.rejects(g.authenticate(token()),/AUTH_DENIED/);
});
test('provider abort fails closed and releases admission slot',async()=>{
 let calls=0;const g=fixture(async(_url,{signal})=>{
  if(calls++)return reply();
  return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true}));
 },{timeoutMs:50});
 const keepAlive=setInterval(()=>{},100);
 try{await assert.rejects(g.authenticate(token()),/AUTH_DENIED/);assert.equal((await g.authenticate(token())).ownerId,a);}finally{clearInterval(keepAlive);}
});
test('bounded in-flight verification, no cached authorization',async()=>{
 let release;const wait=new Promise(r=>{release=r;});let calls=0;
 const g=fixture(async()=>{calls++;await wait;return reply();});
 const pending=Array.from({length:8},()=>g.authenticate(token()));
 await assert.rejects(g.authenticate(token()),/AUTH_DENIED/);assert.equal(calls,8);
 release();await Promise.all(pending);await g.authenticate(token());assert.equal(calls,9);
});
test('execution remains locked even after identity verification',async()=>{
 const g=fixture();const id=await g.authenticate(token());assert.throws(()=>g.authorizeExecution(id),/EXECUTION_AUTH_LOCKED/);
});
