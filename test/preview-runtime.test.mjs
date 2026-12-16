import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startPreviewRuntime} from '../src/preview-runtime.mjs';
import {openPreviewAccounts,hashPassword,verifyPassword} from '../src/preview-accounts.mjs';
import {createModelRouter} from '../src/model-router.mjs';

function scratch(t){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-preview-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}
async function start(t,{modelRouter=null,allowRegistration=true}={}){
 const dir=scratch(t);
 const runtime=await startPreviewRuntime({
  port:0,
  host:'127.0.0.1',
  accountsPath:join(dir,'accounts.sqlite'),
  memoryPath:join(dir,'memory.sqlite'),
  modelRouter,
  allowRegistration
 });
 t.after(()=>runtime.close());
 return runtime;
}
async function call(runtime,{path,method='POST',body={},headers={}}={}){
 const r=await fetch(runtime.origin+path,{method,headers:{'Content-Type':'application/json','X-Eternyx-Preview':'1',...headers},body:method==='GET'?undefined:JSON.stringify(body)});
 let value=null;
 try{value=await r.json();}catch{value=null;}
 return {status:r.status,value,headers:r.headers};
}
async function register(runtime,email='operator@example.com',password='correct horse battery'){
 const result=await call(runtime,{path:'/api/account/register',body:{email,password,displayName:'Operator'}});
 return result;
}

test('the preview account store hashes passwords and refuses duplicates',t=>{
 const dir=scratch(t);
 const accounts=openPreviewAccounts({path:join(dir,'accounts.sqlite')});
 t.after(()=>accounts.close());
 const account=accounts.register({email:'Person@Example.com',password:'correct horse battery'});
 assert.equal(account.email,'person@example.com');
 assert.equal(account.displayName,'Person');
 assert.ok(account.id);
 assert.throws(()=>accounts.register({email:'person@example.com',password:'correct horse battery'}),/ACCOUNT_EXISTS/);
 assert.equal(accounts.authenticate({email:'person@example.com',password:'correct horse battery'}).id,account.id);
 assert.throws(()=>accounts.authenticate({email:'person@example.com',password:'wrong password here'}),/INVALID_CREDENTIALS/);
 const {salt,hash}=hashPassword('correct horse battery');
 assert.equal(verifyPassword('correct horse battery',salt,hash),true);
 assert.equal(verifyPassword('wrong password here',salt,hash),false);
 assert.ok(!salt.includes('correct horse battery'));
 accounts.setProfile(account.id,{displayName:'Renamed'});
 accounts.setSettings(account.id,{theme:'light',accent:'teal'});
 assert.deepEqual(
  {displayName:accounts.profile(account.id).displayName,theme:accounts.profile(account.id).theme,accent:accounts.profile(account.id).accent},
  {displayName:'Renamed',theme:'light',accent:'teal'}
 );
 accounts.close();
 assert.throws(()=>accounts.profile(account.id),/ACCOUNTS_CLOSED/);
});

test('the preview runtime reports its rehearsal mode and refuses anonymous workspace calls',async t=>{
 const runtime=await start(t);
 const session=await call(runtime,{path:'/api/session',method:'GET'});
 assert.equal(session.status,200);
 assert.equal(session.value.mode,'preview-rehearsal');
 assert.equal(session.value.authenticated,false);
 assert.equal(session.value.registrationEnabled,true);
 assert.ok(session.value.banner.includes('not a production deployment'));
 assert.equal(session.value.tools.length,5);
 const chat=await call(runtime,{path:'/api/chat',body:{message:'hello'}});
 assert.equal(chat.status,401);
 assert.equal(chat.value.error,'SIGN_IN_REQUIRED');
 const plan=await call(runtime,{path:'/api/plan',body:{objective:'sum'}});
 assert.equal(plan.status,401);
});

test('a signed-in account reviews and executes a real mission',async t=>{
 const runtime=await start(t);
 const created=await register(runtime);
 assert.equal(created.status,200);
 assert.equal(created.value.account.email,'operator@example.com');
 const cookie=created.headers.get('set-cookie');
 assert.ok(cookie.includes('eternyx_preview='));
 assert.ok(cookie.includes('HttpOnly'));
 assert.ok(cookie.includes('SameSite=Strict'));
 const auth={cookie};
 const tokenAuth={'x-eternyx-preview-session':created.value.sessionToken};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(session.value.authenticated,true);
 const tokenSession=await call(runtime,{path:'/api/session',method:'GET',headers:tokenAuth});
 assert.equal(tokenSession.value.authenticated,true);
 assert.equal(tokenSession.value.account.email,'operator@example.com');
 assert.equal(session.value.authenticated,true);
 const review=await call(runtime,{path:'/api/review',body:{objective:'Sum the sample values',tasks:[{id:'task-1',tool:'math.sum',input:{values:[12,25,8]}}]},headers:auth});
 assert.equal(review.status,200);
 assert.equal(review.value.state,'awaiting_review');
 const unapproved=await call(runtime,{path:'/api/execute',body:{reviewId:review.value.reviewId,reviewHash:review.value.reviewHash,confirmation:'APPROVE wrong'},headers:auth});
 assert.equal(unapproved.status,403);
 assert.equal(unapproved.value.error,'APPROVAL_REQUIRED');
 const executed=await call(runtime,{path:'/api/execute',body:{reviewId:review.value.reviewId,reviewHash:review.value.reviewHash,confirmation:'APPROVE '+review.value.reviewHash},headers:auth});
 assert.equal(executed.status,200);
 assert.equal(executed.value.state,'completed');
 assert.equal(executed.value.result.receipts[0].status,'verified');
 assert.equal(executed.value.result.receipts[0].output.sum,45);
});

test('sign-up and sign-in work behind a TLS-terminating proxy',async t=>{
 const runtime=await start(t);
 const host=new URL(runtime.origin).host;
 const proxied={origin:'https://public-preview.example',host,'x-forwarded-proto':'https','x-forwarded-host':'public-preview.example'};
 const registered=await call(runtime,{path:'/api/account/register',body:{email:'proxy@example.com',password:'correct horse battery'},headers:proxied});
 assert.equal(registered.status,200);
 assert.equal(registered.value.account.email,'proxy@example.com');
 assert.ok(registered.value.sessionToken);
 const signedIn=await call(runtime,{path:'/api/account/sign-in',body:{email:'proxy@example.com',password:'correct horse battery'},headers:proxied});
 assert.equal(signedIn.status,200);
 assert.ok(signedIn.value.sessionToken);
});

test('the preview runtime refuses cross-origin writes and missing preview headers',async t=>{
 const runtime=await start(t);
 const crossOrigin=await call(runtime,{path:'/api/account/register',body:{email:'x@example.com',password:'correct horse battery'},headers:{origin:'https://evil.example'}});
 assert.equal(crossOrigin.status,403);
 assert.equal(crossOrigin.value.error,'CROSS_ORIGIN_DENIED');
 const noHeader=await fetch(runtime.origin+'/api/account/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'x@example.com',password:'correct horse battery'})});
 assert.equal(noHeader.status,403);
 const body=await noHeader.json();
 assert.equal(body.error,'PREVIEW_HEADER_REQUIRED');
});

test('the preview runtime exposes no external channel, host execution or credential route',async t=>{
 const runtime=await start(t);
 for(const path of ['/api/exec','/api/shell','/api/credentials','/api/env','/api/webhook','/api/send','/api/pay']){
  const result=await call(runtime,{path,body:{}});
  assert.equal(result.status,404);
 }
 const created=await register(runtime);
 const auth={cookie:created.headers.get('set-cookie')};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.deepEqual(session.value.tools,['text.stats','math.sum','math.summary','text.find','data.columnTotals']);
});

test('a denied tool is refused before execution',async t=>{
 const runtime=await start(t);
 const created=await register(runtime);
 const auth={cookie:created.headers.get('set-cookie')};
 const review=await call(runtime,{path:'/api/review',body:{objective:'Run something',tasks:[{id:'task-1',tool:'shell.exec',input:{command:'ls'}}]},headers:auth});
 assert.equal(review.status,400);
 assert.equal(review.value.error,'INVALID_REVIEW');
});

test('saved notes stay scoped to the signed-in account',async t=>{
 const runtime=await start(t);
 const first=await register(runtime,'one@example.com');
 const second=await register(runtime,'two@example.com');
 const firstCookie={cookie:first.headers.get('set-cookie')};
 const secondCookie={cookie:second.headers.get('set-cookie')};
 const saved=await call(runtime,{path:'/api/memory/save',body:{kind:'note',title:'Private',body:'Only mine'},headers:firstCookie});
 assert.equal(saved.status,200);
 const listed=await call(runtime,{path:'/api/memory/list',body:{},headers:secondCookie});
 assert.equal(listed.value.records.length,0);
 const own=await call(runtime,{path:'/api/memory/list',body:{},headers:firstCookie});
 assert.equal(own.value.records.length,1);
});

test('an account can delete itself and its notes, and every session it owned ends',async t=>{
 const runtime=await start(t);
 const created=await register(runtime);
 const auth={cookie:created.headers.get('set-cookie')};
 const tokenAuth={'x-eternyx-preview-session':created.value.sessionToken};
 const second=await call(runtime,{path:'/api/account/sign-in',body:{email:'operator@example.com',password:'correct horse battery'}});
 assert.equal(second.status,200);
 const secondAuth={'x-eternyx-preview-session':second.value.sessionToken};
 const saved=await call(runtime,{path:'/api/memory/save',body:{kind:'note',title:'To delete',body:'Temporary'},headers:auth});
 assert.equal(saved.status,200);
 const wrong=await call(runtime,{path:'/api/account/delete',body:{password:'WRONG_PASSWORD_VALUE_9'},headers:auth});
 assert.equal(wrong.status,401);
 const deleted=await call(runtime,{path:'/api/account/delete',body:{password:'correct horse battery'},headers:auth});
 assert.equal(deleted.status,200);
 assert.equal(deleted.value.deleted,true);
 const afterDelete=await call(runtime,{path:'/api/memory/list',body:{},headers:secondAuth});
 assert.equal(afterDelete.status,401);
 const signInAgain=await call(runtime,{path:'/api/account/sign-in',body:{email:'operator@example.com',password:'correct horse battery'}});
 assert.equal(signInAgain.status,401);
});

test('signing out everywhere ends every session of the account',async t=>{
 const runtime=await start(t);
 await register(runtime);
 const second=await call(runtime,{path:'/api/account/sign-in',body:{email:'operator@example.com',password:'correct horse battery'}});
 const secondAuth={'x-eternyx-preview-session':second.value.sessionToken};
 const first=await call(runtime,{path:'/api/account/sign-in',body:{email:'operator@example.com',password:'correct horse battery'}});
 const firstAuth={'x-eternyx-preview-session':first.value.sessionToken};
 const revoked=await call(runtime,{path:'/api/account/sign-out-everywhere',body:{},headers:firstAuth});
 assert.equal(revoked.status,200);
 assert.ok(revoked.value.sessionsRevoked>=2);
 const after=await call(runtime,{path:'/api/memory/list',body:{},headers:secondAuth});
 assert.equal(after.status,401);
});

test('the model budget of an account is bounded and the refusal is named',async t=>{
 const dir=scratch(t);
 const router=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'stub',adapter:{generate:async()=>JSON.stringify({reply:'stub reply'})},maxActive:1}],
  routes:{chat:'stub'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),modelRouter:router,maxModelCallsPerHour:1});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const first=await call(runtime,{path:'/api/chat',body:{message:'hello'},headers:auth});
 assert.equal(first.status,200);
 assert.equal(first.value.reply,'stub reply');
 const second=await call(runtime,{path:'/api/chat',body:{message:'again'},headers:auth});
 assert.equal(second.status,429);
 assert.equal(second.value.error,'MODEL_QUOTA_EXCEEDED');
 // The refusal is per account: another account still has its own budget.
 const other=await register(runtime,'other@example.com');
 const otherAuth={'x-eternyx-preview-session':other.value.sessionToken};
 const third=await call(runtime,{path:'/api/chat',body:{message:'hello'},headers:otherAuth});
 assert.equal(third.status,200);
});

test('the session reports the model budget remaining, and it matches what chat spends',async t=>{
 const dir=scratch(t);
 const router=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'stub',adapter:{generate:async()=>JSON.stringify({reply:'stub reply'})},maxActive:1}],
  routes:{chat:'stub'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),modelRouter:router,maxModelCallsPerHour:5});
 t.after(()=>runtime.close());
 const anon=await call(runtime,{path:'/api/session',method:'GET'});
 assert.equal(anon.value.modelQuota,undefined);
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const before=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(before.value.modelQuota.limit,5);
 assert.equal(before.value.modelQuota.used,0);
 assert.equal(before.value.modelQuota.remaining,5);
 assert.ok(before.value.modelQuota.resetsAt>Date.now());
 const chat=await call(runtime,{path:'/api/chat',body:{message:'hello'},headers:auth});
 assert.equal(chat.status,200);
 assert.equal(chat.value.modelQuota.remaining,4);
 const after=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(after.value.modelQuota.used,1);
 assert.equal(after.value.modelQuota.remaining,4);
});

test('registration can be closed and sign-in is required for the workspace',async t=>{
 const runtime=await start(t,{allowRegistration:false});
 const closed=await register(runtime);
 assert.equal(closed.status,403);
 assert.equal(closed.value.error,'REGISTRATION_DISABLED');
});

test('chat can be served by a hosted provider while planning stays local',async t=>{
 const dir=scratch(t);
 const localRouter=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'local',adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'t1',tool:'math.sum',input:{values:[1,2]}}]})},maxActive:1}],
  routes:{planning:'local'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const hostedRouter=createModelRouter({
  mode:'hosted-candidate',
  providers:[{id:'hosted',adapter:{locality:'remote',generate:async()=>JSON.stringify({reply:'hosted reply'})},maxActive:1}],
  routes:{chat:'hosted'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),modelRouter:localRouter,chatRouter:hostedRouter,chatModelName:'hosted-model',chatLocality:'remote'});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(session.value.chatLocality,'remote');
 assert.equal(session.value.chatModel,'hosted-model');
 assert.equal(session.value.chatEnabled,true);
 assert.equal(session.value.planningEnabled,true);
 const chat=await call(runtime,{path:'/api/chat',body:{message:'hello'},headers:auth});
 assert.equal(chat.status,200);
 assert.equal(chat.value.reply,'hosted reply');
 const plan=await call(runtime,{path:'/api/plan',body:{objective:'sum the values'},headers:auth});
 assert.equal(plan.status,200);
 assert.equal(plan.value.state,'awaiting_review');
});

test('a plan that the model could not produce is refused with a reason, and nothing executes',async t=>{
 const dir=scratch(t);
 const localRouter=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'local',adapter:{generate:async()=>{throw Error('boom');}},maxActive:1}],
  routes:{planning:'local'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),memoryPath:join(dir,'memory.sqlite'),modelRouter:localRouter});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const plan=await call(runtime,{path:'/api/plan',body:{objective:'sum the values'},headers:auth});
 // The router reports that the model failed; the preview tells the caller that
 // honestly and says nothing ran, rather than a bare opaque failure.
 assert.equal(plan.status,502);
 assert.equal(plan.value.error,'MODEL_UNAVAILABLE');
 assert.match(plan.value.reason,/nothing was executed/);
 assert.equal(plan.value.executed,undefined);
 // Nothing was approved, so there is nothing to execute.
 const exec=await call(runtime,{path:'/api/execute',body:{reviewId:'x',reviewHash:'y',confirmation:'APPROVE y'},headers:auth});
 assert.notEqual(exec.status,200);
 assert.equal(exec.value.state,undefined);
});

test('an executed mission is recorded in durable history and read back',async t=>{
 const dir=scratch(t);
 const localRouter=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'local',adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'t1',tool:'math.sum',input:{values:[480,512]}}]})},maxActive:1}],
  routes:{planning:'local'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),memoryPath:join(dir,'memory.sqlite'),historyPath:join(dir,'missions.sqlite'),modelRouter:localRouter});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(session.value.historyEnabled,true);
 // Nothing recorded before anything runs.
 const before=await fetch(runtime.origin+'/api/missions',{headers:auth});
 assert.equal(before.status,200);
 assert.deepEqual((await before.json()).missions,[]);
 // Plan, approve and execute a real mission.
 const plan=await call(runtime,{path:'/api/plan',body:{objective:'Compute the sum of 480 and 512.'},headers:auth});
 assert.equal(plan.status,200);
 const {reviewId,reviewHash}=plan.value;
 const exec=await call(runtime,{path:'/api/execute',body:{reviewId,reviewHash,confirmation:'APPROVE '+reviewHash},headers:auth});
 assert.equal(exec.status,200);
 assert.equal(exec.value.result.receipts[0].output.sum,992);
 // The mission now appears in history, completed with its task verified.
 const after=await fetch(runtime.origin+'/api/missions',{headers:auth});
 assert.equal(after.status,200);
 const body=await after.json();
 assert.equal(body.missions.length,1);
 assert.equal(body.missions[0].status,'completed');
 assert.equal(body.missions[0].taskCount,1);
 assert.equal(body.missions[0].verifiedCount,1);
 assert.equal(body.summary.total,1);
 assert.equal(body.summary.verified,1);
});

test('a recorded mission can be replayed into a fresh review but never auto-executes',async t=>{
 const dir=scratch(t);
 const localRouter=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'local',adapter:{generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'t1',tool:'math.sum',input:{values:[480,512]}}]})},maxActive:1}],
  routes:{planning:'local'},
  maxCalls:16,maxActive:1,maxInputBytes:65536
 });
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite'),memoryPath:join(dir,'memory.sqlite'),historyPath:join(dir,'missions.sqlite'),modelRouter:localRouter});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const plan=await call(runtime,{path:'/api/plan',body:{objective:'Compute the sum of 480 and 512.'},headers:auth});
 const {reviewId,reviewHash}=plan.value;
 const exec=await call(runtime,{path:'/api/execute',body:{reviewId,reviewHash,confirmation:'APPROVE '+reviewHash},headers:auth});
 assert.equal(exec.status,200);
 const missionId=exec.value.result.missionId;
 // Replay returns a fresh review of the stored graph, not an execution.
 const replay=await call(runtime,{path:'/api/missions/replay',body:{missionId},headers:auth});
 assert.equal(replay.status,200);
 assert.equal(replay.value.replayed,true);
 assert.equal(replay.value.executed,false);
 assert.deepEqual(replay.value.mission.tasks,[{id:'t1',tool:'math.sum',input:{values:[480,512]}}]);
 // The replayed review can be approved and executed again, producing a new record.
 const again=await call(runtime,{path:'/api/execute',body:{reviewId:replay.value.reviewId,reviewHash:replay.value.reviewHash,confirmation:'APPROVE '+replay.value.reviewHash},headers:auth});
 assert.equal(again.status,200);
 assert.equal(again.value.result.receipts[0].output.sum,992);
 // A mission that does not exist is a 404, not a silent replay of nothing.
 const missing=await call(runtime,{path:'/api/missions/replay',body:{missionId:'does-not-exist'},headers:auth});
 assert.equal(missing.status,404);
});

// The agent inside the live preview. It is the same loop the library runs:
// a goal becomes a plan, the plan is validated, the steps run against the
// local tools, and a step that needs a decision stops and asks.
const MUSE_PLAN=JSON.stringify({
 objective:'Compute the sum of 480 and 512.',
 steps:[
  {id:'s1',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[480,512]}},
  {id:'s2',kind:'respond',title:'Answer',text:'The total is 992.'}
 ]
});
const MUSE_APPROVAL_PLAN=JSON.stringify({
 objective:'Delete the record.',
 steps:[
  {id:'s1',kind:'approval',title:'Confirm',question:'Delete the record?',risk:'high'},
  {id:'s2',kind:'respond',title:'Answer',text:'Deleted.'}
 ]
});
async function startWithAgent(t,reply){
 const dir=scratch(t);
 const router=createModelRouter({
  mode:'local-rehearsal',
  providers:[{id:'local',adapter:{generate:async()=>reply},maxActive:1}],
  routes:{planning:'local'},
  maxCalls:16,maxActive:1,maxInputBytes:262144
 });
 const runtime=await startPreviewRuntime({
  port:0,
  host:'127.0.0.1',
  accountsPath:join(dir,'accounts.sqlite'),
  museThreadsPath:join(dir,'muse-threads.sqlite'),
  museMemoryPath:join(dir,'muse-memory.sqlite'),
  modelRouter:router
 });
 t.after(()=>runtime.close());
 return runtime;
}

test('the live preview runs a goal through the agent to a verified outcome',async t=>{
 const runtime=await startWithAgent(t,MUSE_PLAN);
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(session.value.museEnabled,true);
 assert.equal(session.value.musePlannerEnabled,true);
 const goal=await call(runtime,{path:'/api/muse/goal',body:{objective:'Compute the sum of 480 and 512.'},headers:auth});
 assert.equal(goal.status,200);
 assert.equal(goal.value.state,'done');
 assert.equal(goal.value.text,'The total is 992.');
 assert.equal(goal.value.evidence.length,1);
 assert.equal(goal.value.evidence[0].tool,'math.sum');
 assert.equal(goal.value.evidence[0].status,'verified');
 assert.ok(goal.value.thread.plan.digest);
 // The thread is durable and readable back.
 const threads=await call(runtime,{path:'/api/muse/threads',method:'GET',headers:auth});
 assert.equal(threads.value.threads.length,1);
 assert.equal(threads.value.threads[0].status,'done');
 const one=await call(runtime,{path:'/api/muse/thread?id='+goal.value.threadId,method:'GET',headers:auth});
 assert.equal(one.value.thread.status,'done');
});

test('the live preview asks for an approval and refuses a wrong confirmation',async t=>{
 const runtime=await startWithAgent(t,MUSE_APPROVAL_PLAN);
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const goal=await call(runtime,{path:'/api/muse/goal',body:{objective:'Delete the record.'},headers:auth});
 assert.equal(goal.value.state,'waiting');
 assert.ok(goal.value.approvalId);
 assert.equal(goal.value.question,'Delete the record?');
 const wrong=await call(runtime,{path:'/api/muse/approve',body:{threadId:goal.value.threadId,approvalId:goal.value.approvalId,confirmation:'yes'},headers:auth});
 assert.equal(wrong.status,403);
 assert.equal(wrong.value.error,'INVALID_CONFIRMATION');
 const approved=await call(runtime,{path:'/api/muse/approve',body:{threadId:goal.value.threadId,approvalId:goal.value.approvalId,confirmation:'APPROVE '+goal.value.approvalId},headers:auth});
 assert.equal(approved.status,200);
 assert.equal(approved.value.state,'done');
});

test('the live preview refuses a denial that is not exact',async t=>{
 const runtime=await startWithAgent(t,MUSE_APPROVAL_PLAN);
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const goal=await call(runtime,{path:'/api/muse/goal',body:{objective:'Delete the record.'},headers:auth});
 const wrong=await call(runtime,{path:'/api/muse/deny',body:{threadId:goal.value.threadId,approvalId:goal.value.approvalId,confirmation:'no'},headers:auth});
 assert.equal(wrong.status,403);
 const denied=await call(runtime,{path:'/api/muse/deny',body:{threadId:goal.value.threadId,approvalId:goal.value.approvalId,confirmation:'DENY '+goal.value.approvalId},headers:auth});
 assert.equal(denied.status,200);
 assert.equal(denied.value.state,'failed');
 assert.equal(denied.value.code,'APPROVAL_DENIED');
});

test('the live preview keeps the agent behind a signed-in account',async t=>{
 const runtime=await startWithAgent(t,MUSE_PLAN);
 const anon=await call(runtime,{path:'/api/muse/goal',body:{objective:'Compute the sum of 480 and 512.'}});
 assert.equal(anon.status,401);
 assert.equal(anon.value.error,'SIGN_IN_REQUIRED');
 const created=await register(runtime);
 const other=await register(runtime,'other@example.com');
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const otherAuth={'x-eternyx-preview-session':other.value.sessionToken};
 await call(runtime,{path:'/api/muse/goal',body:{objective:'Compute the sum of 480 and 512.'},headers:auth});
 const theirs=await call(runtime,{path:'/api/muse/threads',method:'GET',headers:otherAuth});
 assert.equal(theirs.value.threads.length,0);
});

test('the live preview reports the agent as off when it has no thread store',async t=>{
 const dir=scratch(t);
 const runtime=await startPreviewRuntime({port:0,host:'127.0.0.1',accountsPath:join(dir,'accounts.sqlite')});
 t.after(()=>runtime.close());
 const created=await register(runtime);
 const auth={'x-eternyx-preview-session':created.value.sessionToken};
 const session=await call(runtime,{path:'/api/session',method:'GET',headers:auth});
 assert.equal(session.value.museEnabled,false);
 const goal=await call(runtime,{path:'/api/muse/goal',body:{objective:'Compute the sum of 480 and 512.'},headers:auth});
 assert.equal(goal.status,503);
 assert.equal(goal.value.error,'MUSE_DISABLED');
});
