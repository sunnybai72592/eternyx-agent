import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openLocalIdentityService} from '../src/local-identity-service.mjs';
import {createHostedIdentityStore} from '../src/hosted-identity-service.mjs';
import {hashPassword,verifyPassword,validPassword} from '../src/password-hashing.mjs';

const PASSWORD='a password long enough';

function local(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-identity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const identity=openLocalIdentityService({path:join(dir,'accounts.sqlite')});
  t.after(()=>identity.close());
  return identity;
}

// A stand-in for a database connection. It records every statement and every
// bound parameter, and answers with canned rows, so the mapping between the
// identity's intent and the statement it sends can be checked without a
// server.
function fakeClient(responses={}){
  const statements=[];
  const client={
   statements,
   async query(text,parameters=[]){
    statements.push({text,parameters});
    const key=Object.keys(responses).find(k=>text.includes(k));
    return {rows:key?(responses[key]||[]):[]};
   },
   async execute(text){statements.push({text,parameters:[]});return {rows:[]};},
   async close(){}
  };
  return client;
}

test('a password is hashed with a salt and never compared in the clear',()=>{
  const {salt,hash}=hashPassword(PASSWORD);
  assert.equal(verifyPassword(PASSWORD,salt,hash),true);
  assert.equal(verifyPassword(PASSWORD+' wrong',salt,hash),false);
  // The digest is not the password in any encoding.
  assert.equal(hash.includes(PASSWORD),false);
  assert.equal(Buffer.from(hash,'base64').toString('utf8').includes(PASSWORD),false);
  // A different salt gives a different digest for the same password.
  const other=hashPassword(PASSWORD);
  assert.notEqual(other.hash,hash);
  assert.equal(verifyPassword(PASSWORD,other.salt,other.hash),true);
});

test('the password policy refuses what it cannot protect',()=>{
  assert.equal(validPassword(PASSWORD),true);
  assert.equal(validPassword('short'),false);
  assert.equal(validPassword(undefined),false);
  assert.equal(validPassword('x'.repeat(2000)),false);
  assert.throws(()=>hashPassword('short'),/INVALID_PASSWORD/);
});

test('the local identity service registers, signs in and refuses a wrong password',async t=>{
  const identity=local(t);
  const account=await identity.register({email:'person@example.test',password:PASSWORD});
  assert.equal(account.email,'person@example.test');
  assert.equal(account.displayName,'person');
  await assert.rejects(identity.register({email:'person@example.test',password:PASSWORD}),/ACCOUNT_EXISTS/);
  await assert.rejects(identity.authenticate({email:'person@example.test',password:'a different password'}),/INVALID_CREDENTIALS/);
  const signed=await identity.authenticate({email:'person@example.test',password:PASSWORD});
  assert.equal(signed.id,account.id);
  await assert.rejects(identity.register({email:'not-an-email',password:PASSWORD}),/INVALID_EMAIL/);
  await assert.rejects(identity.register({email:'other@example.test',password:'short'}),/INVALID_PASSWORD/);
});

test('the local identity service issues a session that expires and is revocable',async t=>{
  const identity=local(t);
  const account=await identity.register({email:'person@example.test',password:PASSWORD});
  const session=await identity.openSession(account);
  assert.ok(await identity.session(session.token));
  // A token that was never issued is not a session.
  assert.equal(await identity.session('not-a-token'),null);
  assert.equal(await identity.revokeSession(session.token),true);
  assert.equal(await identity.session(session.token),null);
  // The account itself is untouched by a revoked session.
  assert.ok(await identity.profile(account.id));
});

test('signing out everywhere revokes every session of that account',async t=>{
  const identity=local(t);
  const account=await identity.register({email:'person@example.test',password:PASSWORD});
  const first=await identity.openSession(account);
  const second=await identity.openSession(account);
  const other=await identity.openSession(await identity.register({email:'other@example.test',password:PASSWORD}));
  assert.equal(await identity.revokeSessionsFor(account.id),2);
  assert.equal(await identity.session(first.token),null);
  assert.equal(await identity.session(second.token),null);
  // Another account's session is not caught by it.
  assert.ok(await identity.session(other.token));
});

test('deleting an account takes its sessions with it',async t=>{
  const identity=local(t);
  const account=await identity.register({email:'person@example.test',password:PASSWORD});
  const session=await identity.openSession(account);
  assert.equal(await identity.remove(account.id),true);
  assert.equal(await identity.profile(account.id),null);
  assert.equal(await identity.session(session.token),null);
  await assert.rejects(identity.remove(account.id),/ACCOUNT_UNKNOWN/);
});

test('the local identity service refuses a reset rather than pretending to offer one',async t=>{
  const identity=local(t);
  await assert.rejects(identity.requestPasswordReset({email:'person@example.test'}),/PASSWORD_RESET_UNAVAILABLE/);
  await assert.rejects(identity.completePasswordReset({token:'x',password:PASSWORD}),/PASSWORD_RESET_UNAVAILABLE/);
});

test('the hosted store sends a digest, never a password',async()=>{
  const client=fakeClient({accounts:[{id:'a1',email:'person@example.test',display_name:'person',theme:'light',accent:'violet',created_at:'2026-01-01T00:00:00Z'}]});
  const store=createHostedIdentityStore({client});
  await store.register({email:'person@example.test',password:PASSWORD});
  const insert=client.statements.find(s=>s.text.startsWith('insert into eternyx_agent_identity.accounts'));
  assert.ok(insert,'the account insert was not sent');
  const sent=JSON.stringify(insert);
  assert.equal(sent.includes(PASSWORD),false);
  // The password is not in the statement text and not in the bound values.
  assert.equal(insert.text.includes(PASSWORD),false);
  assert.equal(insert.parameters.some(p=>String(p).includes(PASSWORD)),false);
  // The salt and the digest are what is bound.
  assert.equal(insert.parameters.length,6);
});

test('the hosted store stores a session token as its digest',async()=>{
  const client=fakeClient({sessions:[{id:'s1',expires_at:'2026-01-01T00:00:00Z'}]});
  const store=createHostedIdentityStore({client});
  await store.openSession({id:'a1'});
  const insert=client.statements.find(s=>s.text.startsWith('insert into eternyx_agent_identity.sessions'));
  assert.ok(insert);
  const digest=insert.parameters[1];
  assert.equal(digest.length,64);
  assert.match(digest,/^[0-9a-f]{64}$/);
  // The token itself is never bound.
  assert.equal(insert.parameters.some(p=>String(p).length===64&&/^[0-9a-f]{64}$/.test(String(p))&&String(p)!==digest),false);
});

test('the hosted store refuses a wrong password with the same code as the local one',async()=>{
  const client=fakeClient({});
  const store=createHostedIdentityStore({client});
  await assert.rejects(store.authenticate({email:'person@example.test',password:PASSWORD}),/INVALID_CREDENTIALS/);
});

test('the hosted store asks for live sessions only',async()=>{
  const client=fakeClient({});
  const store=createHostedIdentityStore({client});
  assert.equal(await store.session('a-token'),null);
  const lookup=client.statements.find(s=>s.text.includes('live_session'));
  assert.ok(lookup,'the live session lookup was not used');
  // The lookup is by digest, not by the token.
  assert.equal(lookup.parameters[0].length,64);
});

test('the hosted store spends a reset exactly once',async()=>{
  const client=fakeClient({spend_reset:[{account_id:'a1'}],revoke_all_sessions:[{revoked:2}],accounts:[{id:'a1',email:'person@example.test',display_name:'person',theme:'light',accent:'violet',created_at:'2026-01-01T00:00:00Z'}]});
  const store=createHostedIdentityStore({client});
  const account=await store.completePasswordReset({token:'a-token',password:'another password here'});
  assert.equal(account.id,'a1');
  const spend=client.statements.find(s=>s.text.includes('spend_reset'));
  assert.ok(spend);
  assert.equal(spend.parameters[0].length,64);
  // The new password is not sent in the clear: it is hashed first.
  const update=client.statements.find(s=>s.text.startsWith('update eternyx_agent_identity.accounts'));
  assert.ok(update);
  assert.equal(JSON.stringify(update).includes('another password here'),false);
  // The reset revoked every session of that account.
  assert.ok(client.statements.some(s=>s.text.includes('revoke_all_sessions')));
});

test('a reset that names no account is refused',async()=>{
  const client=fakeClient({spend_reset:[]});
  const store=createHostedIdentityStore({client});
  await assert.rejects(store.completePasswordReset({token:'a-token',password:'another password here'}),/INVALID_RESET_TOKEN/);
});

test('the hosted store never answers a reset request with a token when a channel is used',async()=>{
  const client=fakeClient({accounts:[]});
  const store=createHostedIdentityStore({client});
  const delivered=[];
  const result=await store.requestPasswordReset({email:'person@example.test',deliver:async message=>{delivered.push(message);}});
  assert.equal(result.state,'accepted');
  assert.equal(result.token,null);
  // An account that does not exist is answered the same way, so the route
  // cannot be used to discover who has an account.
  assert.equal(delivered.length,0);
});

test('the local and the hosted identity service have the same surface',async t=>{
  const identity=local(t);
  const expected=['register','authenticate','profile','setProfile','setSettings','remove','total','openSession','session','revokeSession','revokeSessionsFor','requestPasswordReset','completePasswordReset'];
  for(const name of expected)assert.equal(typeof identity[name],'function',name+' is missing from the local service');
  const hosted=createHostedIdentityStore({client:fakeClient({})});
  for(const name of expected)assert.equal(typeof hosted[name],'function',name+' is missing from the hosted store');
});
