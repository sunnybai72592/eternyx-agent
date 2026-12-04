import test from 'node:test';import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createModelRouter} from '../src/model-router.mjs';
import {createIntelligenceOS} from '../src/intelligence-os.mjs';
import {encodeUniverseStatus} from '../src/universe-bridge.mjs';
import {startLocalWeb} from '../src/local-web.mjs';
const scope={actor:'local',tenant:'local',businessId:'store',sellerId:'seller'};
const objective='Add 2 and 3';
const request={eventId:'e',objective,consent:'USE_CONFIGURED_LOCAL_MODEL_ONCE'};
const sum=JSON.stringify({status:'planned',tasks:[{id:'t',tool:'math.sum',input:{values:[2,3]}}]});
const reply=JSON.stringify({reply:'Hello'});
const provider=(id,generate,maxActive=1)=>({id,adapter:{generate},maxActive});
const cfg=(providers=[provider('p',async()=>sum),provider('c',async()=>reply)],routes={planning:'p',chat:'c'})=>({providers,routes,maxCalls:8,maxActive:2});
const make=opts=>createIntelligenceOS({mode:'local-rehearsal',scope,modelConfig:cfg(),...opts});
const route=opts=>createModelRouter({mode:'local-rehearsal',...cfg(),...opts});
const approval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const prompt={system:'system',objective:'objective'};
test('router default locked, unknown purposes and unregistered routes denied',()=>{
 assert.throws(()=>createModelRouter(),/LOCKED/);assert.throws(()=>route({routes:{planning:'absent'}}),/INVALID_ROUTER_ROUTE/);assert.throws(()=>route().adapter('research'),/PURPOSE_DISABLED/);assert.throws(()=>route({routes:{toString:'p'}}),/INVALID_ROUTER_ROUTE/);
});
test('purpose routes use exact selected providers with isolated context',async()=>{
 let calls=[];const r=route(cfg([provider('p',async x=>{calls.push(['p',x]);return sum;}),provider('c',async x=>{calls.push(['c',x]);return reply;})]));
 await r.adapter('planning').generate({...prompt,context:'[]'});await r.adapter('chat').generate({...prompt,conversation:'[]'});
 assert.deepEqual(calls.map(x=>[x[0],Object.keys(x[1])]),[['p',['system','objective','context']],['c',['system','objective','conversation']]]);
 await assert.rejects(r.adapter('chat').generate({...prompt,context:'[]'}),/INVALID_ROUTED_REQUEST/);await assert.rejects(r.adapter('planning').generate({...prompt,provider:'c'}),/INVALID_ROUTED_REQUEST/);assert.equal(r.status().calls,2);
});
test('failed model calls count against budget and do not fall back',async()=>{
 let other=0;const r=route({...cfg([provider('p',async()=>{throw Error('secret');}),provider('c',async()=>{other++;return reply;})]),maxCalls:1});
 await assert.rejects(r.adapter('planning').generate(prompt),/^Error: ROUTED_MODEL_FAILED$/);await assert.rejects(r.adapter('chat').generate(prompt),/BUDGET/);assert.equal(other,0);assert.equal(r.status().providers[0].failures,1);
});
test('shared provider admission holds slot until actual settlement and close discards late output',async()=>{
 let finish;const r=route(cfg([provider('p',()=>new Promise(resolve=>{finish=resolve;}))],{planning:'p',chat:'p'}));const pending=r.adapter('planning').generate(prompt);
 await assert.rejects(r.adapter('chat').generate(prompt),/BUSY/);r.close();assert.equal(r.status().active,1);finish(sum);await assert.rejects(pending,/ROUTED_MODEL_FAILED/);assert.equal(r.status().active,0);await assert.rejects(r.adapter('planning').generate(prompt),/CLOSED/);
});
test('aggregate byte budget rejects before provider invocation',async()=>{
 let calls=0;const r=route({...cfg([provider('p',async()=>{calls++;return sum;})],{planning:'p'}),maxInputBytes:4096});
 await assert.rejects(r.adapter('planning').generate({...prompt,system:'x'.repeat(4100)}),/BUDGET/);assert.equal(calls,0);
});
test('model-independent OS executes manual mission with no model configured',()=>{
 const os=make({modelConfig:null}),p=os.prepare({eventId:'e',capability:'compute.mission',input:{objective,tasks:JSON.parse(sum).tasks}});assert.equal(os.execute(approval(p)).result.output.receipts[0].output.sum,5);assert.equal(os.status().model,null);
});
test('model plan flows into kernel review and never auto-executes',async()=>{
 const os=make();const p=await os.plan(request);assert.equal(p.state,'proposed');assert.equal(p.executed,false);assert.equal(p.review.result,null);
 assert.equal((await os.plan(request)).review.id,p.review.id);assert.equal(os.status().model.calls,1);
 await assert.rejects(os.plan({...request,objective:'changed'}),/CONFLICT/);assert.throws(()=>os.execute({...approval(p.review),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 assert.equal(os.execute(approval(p.review)).result.output.receipts[0].output.sum,5);assert.equal((await os.plan(request)).executed,true);
 assert.equal((await os.reply({message:'Hi'})).reply,'Hello');
});
test('model-supplied shell and approval fields fail closed',async()=>{
 for(const raw of [JSON.stringify({status:'planned',tasks:[{id:'x',tool:'shell',input:{}}]}),JSON.stringify({...JSON.parse(sum),approval:true})]){
  const os=make({modelConfig:cfg([provider('p',async()=>raw)],{planning:'p'})});assert.equal((await os.plan(request)).state,'failed');assert.equal(os.status().runs.length,0);
 }
});
test('cancelled objective cannot be revived by a late model response',async()=>{
 let finish;const os=make({modelConfig:cfg([provider('p',()=>new Promise(r=>{finish=r;}))],{planning:'p'})});const pending=os.plan(request);os.cancelObjective('e');finish(sum);assert.equal((await pending).state,'cancelled');assert.equal(os.status().runs.length,0);
});
test('closing OS cancels outstanding reviews and denies further actions',()=>{
 const os=make(),p=os.prepare({eventId:'e',capability:'compute.mission',input:{objective,tasks:JSON.parse(sum).tasks}});os.close();assert.equal(os.inspect(p.id).state,'cancelled');assert.throws(()=>os.execute(approval(p)),/CLOSED/);
});
test('signed Universe metadata integrates with reviewed kernel, rejects replay and never enables remote execution',()=>{
 const keys=generateKeyPairSync('ed25519');const os=make({modelConfig:null,universePublicKey:keys.publicKey,clock:()=>1500});const snapshot={contract:'eternyx-universe-status-v1',issuer:'eternyx-universe',audience:'eternyx-agent',owner:scope.actor,tenant:scope.tenant,nonce:'a'.repeat(32),issuedAt:1000,expiresAt:2000,sourceRevision:'a'.repeat(40),capabilities:[{id:'workspace',status:'available'}]};
 const input={snapshot,signature:sign(null,Buffer.from(encodeUniverseStatus(snapshot)),keys.privateKey).toString('base64url')};
 assert.throws(()=>make().prepare({eventId:'e',capability:'connect.universe-status',input}),/CAPABILITY_LOCKED/);
 const p=os.prepare({eventId:'e',capability:'connect.universe-status',input}),done=os.execute(approval(p));assert.equal(done.result.output.signatureVerified,true);assert.ok(done.result.output.capabilities.every(c=>c.execution==='locked'));
 const q=os.prepare({eventId:'f',capability:'connect.universe-status',input});assert.equal(os.execute(approval(q)).state,'failed');assert.throws(()=>os.prepare({eventId:'g',capability:'connect.remote',input:{}}),/CAPABILITY_LOCKED/);
});
test('existing loopback web chat and planning use purpose-specific router with shared budget',async t=>{
 const r=route({...cfg(),maxCalls:2});const w=await startLocalWeb({port:0,modelRouter:r});t.after(()=>w.close());const {token}=await(await fetch(w.origin+'/api/session')).json();
 const post=(path,body)=>fetch(w.origin+path,{method:'POST',headers:{Origin:w.origin,'X-Eternyx-Token':token,'Content-Type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await(await post('/api/chat',{message:'Hi'})).json()).reply,'Hello');
 const p=await(await post('/api/plan',{objective})).json();assert.equal(p.state,'awaiting_review');assert.equal((await post('/api/execute',{reviewId:p.reviewId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash})).status,200);
 assert.equal((await post('/api/chat',{message:'again'})).status,502);assert.equal(r.status().calls,2);
});

test('cancelled planning holds its slot until adapter actually settles',async()=>{
 let finish;const os=make({modelConfig:cfg([provider('p',()=>new Promise(r=>{finish=r;}))],{planning:'p'})});
 const first=os.plan(request);os.cancelObjective('e');
 await assert.rejects(os.plan({...request,eventId:'next'}),/OS_PLANNING_BUSY/);
 assert.equal(os.status().objectives.length,1);finish(sum);await first;
 const next=os.plan({...request,eventId:'next'});finish(sum);const r=await next;
 assert.equal(r.state,'proposed');assert.equal(os.execute(approval(r.review)).state,'completed');
 assert.equal((await os.plan({...request,eventId:'next'})).state,'completed');
});
