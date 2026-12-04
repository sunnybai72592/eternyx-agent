import test from 'node:test';
import assert from 'node:assert/strict';
import {createAuthSession} from '../src/auth-session.mjs';
const now=1800000000;
const a='10000000-0000-0000-0000-000000000001',b='10000000-0000-0000-0000-000000000002',sid='20000000-0000-0000-0000-000000000001';
const issuer='https://devnstkszrtftfvcunwo.supabase.co/auth/v1';
const seg=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const jwt=(sub=a,session_id=sid)=>seg({alg:'ES256'})+'.'+seg({iss:issuer,aud:'authenticated',role:'authenticated',is_anonymous:false,sub,session_id,iat:now-10,exp:now+300})+'.c2ln';
const tokens=(sub=a,refresh='synthetic_refresh_1',session_id=sid)=>({token_type:'bearer',access_token:jwt(sub,session_id),refresh_token:refresh});
const reply=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
const user=sub=>({id:sub,is_anonymous:false,email_confirmed_at:'2026-01-01T00:00:00Z'});
const config={enabled:true,publishableKey:'sb_publishable_synthetic_test_key',clock:()=>now*1000};
const email='synthetic@example.test',password='synthetic-password-only';
function fixture(handler=()=>reply(tokens()),opts={}){
 const calls=[];
 const session=createAuthSession({...config,...opts,fetchImpl:async(url,o)=>{
  assert.ok(url.startsWith(issuer+'/'));assert.equal(o.redirect,'error');calls.push({url,o});
  if(url.endsWith('/user')){const sub=JSON.parse(Buffer.from(o.headers.authorization.split('.')[1],'base64url')).sub;return reply(user(sub));}
  return handler(url,o);
 }});
 return {session,calls};
}
test('disabled by default and signup callback must be explicit HTTPS',()=>{
 assert.throws(()=>createAuthSession(),/DISABLED/);
 for(const url of [undefined,'http://example.test/auth/callback','https://example.test/wrong','https://example.test/auth/callback?x=1'])assert.throws(()=>fixture(undefined,{registrationEnabled:true,confirmationUrl:url}),/INVALID_CONFIRMATION_URL/);
});
test('password sign-in verifies provider identity and never returns tokens',async()=>{
 const {session,calls}=fixture();
 const id=await session.signIn(email,password);
 assert.deepEqual(id,{ownerId:a,sessionId:sid,expiresAt:now+300,scope:'profile-only'});
 assert.equal(calls[0].url,issuer+'/token?grant_type=password');assert.deepEqual(JSON.parse(calls[0].o.body),{email,password});
 assert.equal((await session.identity()).ownerId,a);assert.equal(calls.length,3);assert.throws(()=>session.authorizeExecution(id),/LOCKED/);
 await assert.rejects(session.signIn(email,password),/DENIED/);
});
test('registration disabled and invalid credentials never call provider',async()=>{
 const {session,calls}=fixture();
 await assert.rejects(session.register(email,password),/DENIED/);await assert.rejects(session.signIn('bad',password),/DENIED/);
 assert.equal(calls.length,0);
});
test('registration PKCE confirmation is one-time and returns minimal identity',async()=>{
 let challenge;
 const {session,calls}=fixture((url,o)=>{
  const body=JSON.parse(o.body);
  if(url.includes('/signup?')){challenge=body.code_challenge;assert.equal(body.code_challenge_method,'s256');assert.ok(!('code_verifier' in body));return reply({id:a});}
  assert.equal(url,issuer+'/token?grant_type=pkce');assert.equal(body.auth_code,'synthetic-code');assert.ok(body.code_verifier.length>=43);
  return reply(tokens());
 },{registrationEnabled:true,confirmationUrl:'https://agent.example.test/auth/callback'});
 assert.deepEqual(await session.register(email,password),{state:'confirmation_required'});
 assert.ok(challenge);assert.ok(calls[0].url.includes(encodeURIComponent('https://agent.example.test/auth/callback')));
 assert.equal((await session.confirmRegistration('synthetic-code')).ownerId,a);
 await assert.rejects(session.confirmRegistration('synthetic-code'),/DENIED/);
});
test('auto-confirmed signup response is denied and not adopted',async()=>{
 const {session}=fixture(()=>reply(tokens()),{registrationEnabled:true,confirmationUrl:'https://agent.example.test/auth/callback'});
 await assert.rejects(session.register(email,password),/DENIED/);await assert.rejects(session.identity(),/DENIED/);
});
test('expired confirmation is denied without exchange',async()=>{
 let t=now*1000;
 const {session,calls}=fixture(()=>reply({id:a}),{registrationEnabled:true,confirmationUrl:'https://agent.example.test/auth/callback',clock:()=>t});
 await session.register(email,password);t+=600000;await assert.rejects(session.confirmRegistration('code'),/DENIED/);assert.equal(calls.length,1);
});
test('refresh rotates server-held credentials and preserves owner/session',async()=>{
 let count=0;
 const {session}=fixture((url,o)=>{
  if(url.includes('password'))return reply(tokens());
  assert.equal(url,issuer+'/token?grant_type=refresh_token');
  assert.equal(JSON.parse(o.body).refresh_token,'synthetic_refresh_'+(count+1));count++;
  return reply(tokens(a,'synthetic_refresh_'+(count+1)));
 });
 await session.signIn(email,password);await session.refresh();await session.refresh();assert.equal(count,2);
});
test('refresh mismatch or failure clears local session without retry',async()=>{
 for(const response of [()=>reply(tokens(b)),()=>reply(tokens(a,'next','20000000-0000-0000-0000-000000000002')),()=>reply({},500)]){
  const {session,calls}=fixture(url=>url.includes('password')?reply(tokens()):response());
  await session.signIn(email,password);await assert.rejects(session.refresh(),/DENIED/);
  const n=calls.length;await assert.rejects(session.refresh(),/DENIED/);await assert.rejects(session.identity(),/DENIED/);assert.equal(calls.length,n);
 }
});
test('logout clears local state whether provider accepts or fails',async()=>{
 for(const status of [204,500]){
  const {session}=fixture((url,o)=>{if(url.includes('password'))return reply(tokens());assert.equal(url,issuer+'/logout?scope=local');assert.equal(o.headers.authorization,'Bearer '+jwt());return new Response(null,{status});});
  await session.signIn(email,password);assert.deepEqual(await session.signOut(),{state:'signed_out',remote:status===204?'accepted':'unconfirmed'});
  await assert.rejects(session.identity(),/DENIED/);assert.deepEqual(await session.signOut(),{state:'signed_out',remote:'not_requested'});
 }
});
test('overlapping mutations denied and session controllers isolated',async()=>{
 let release;const wait=new Promise(r=>{release=r;});
 const {session}=fixture(async()=>{await wait;return reply(tokens());});
 const inFlight=session.signIn(email,password);await assert.rejects(session.signOut(),/DENIED/);await assert.rejects(session.signIn(email,password),/DENIED/);
 const other=fixture().session;await assert.rejects(other.identity(),/DENIED/);release();await inFlight;assert.equal((await session.identity()).ownerId,a);
});
test('malformed, oversized and upstream errors never expose secrets',async()=>{
 for(const response of [()=>reply({pad:'x'.repeat(66000)}),()=>reply({token_type:'wrong'}),()=>{throw Error(password);}]){
  const {session}=fixture(response);await assert.rejects(session.signIn(email,password),/^Error: AUTH_FLOW_DENIED$/);
 }
});
