import test from 'node:test';
import assert from 'node:assert/strict';
import {createConnectorTransport} from '../src/connector-transport.mjs';
import {createPrincipalAuthority} from '../src/principal.mjs';
const key=Buffer.from('c'.repeat(32));
const origins=[{id:'local',origin:'http://127.0.0.1:9911',paths:['/api/values']}];
const token=(role='operator',tenant='acme',sub='alice',authority)=>authority.issue({sub,tenant,role,ttlMs:60000}).token;
const respond=(body,{status=200,headers={}}={})=>new Response(typeof body==='string'?body:JSON.stringify(body),{status,headers:{'content-type':'application/json',...headers}});
function transport(t,{fetchImpl,origins:o=origins}={},options={}){
 const calls=[];
 const impl=fetchImpl??(async(request)=>{calls.push(request);return respond({ok:true});});
 const authority=createPrincipalAuthority({key});
 const c=createConnectorTransport({mode:'loopback-rehearsal',origins:o,authority,fetchImpl:impl,...options});
 t.after(()=>authority.close());
 return {c,calls,authority};
}
test('a reviewed read reaches the allowlisted origin',async t=>{
 const {c,calls,authority}=transport(t);
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 assert.equal(run.state,'awaiting_review');
 assert.equal(run.manifest.externalActions,false);
 const done=await c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(done.result.payload.ok,true);
 assert.equal(calls.length,1);
 assert.equal(calls[0].url,'http://127.0.0.1:9911/api/values');
});
test('the reviewed body is the body that is sent',async t=>{
 const {c,calls,authority}=transport(t);
 const token_=token('specialist','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'POST',path:'/api/values',body:{total:4250}});
 // The manifest commits to the body by its hash and does not carry it.
 assert.equal(Object.hasOwn(run.manifest,'body'),false);
 assert.match(run.manifest.bodyHash,/^[0-9a-f]{64}$/);
 const done=await c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash});
 assert.equal(done.state,'completed');
 assert.equal(calls.length,1);
 assert.equal(calls[0].method,'POST');
 assert.equal(await calls[0].clone().text(),JSON.stringify({total:4250}));
});
test('an unapproved write is denied',async t=>{
 const {c,calls,authority}=transport(t);
 const token_=token('specialist','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'POST',path:'/api/values',body:{a:1}});
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'no'}),/CONNECTOR_APPROVAL_REQUIRED/);
 assert.equal(calls.length,0);
});
test('a path outside the allowlist is denied',async t=>{
 const {c,authority}=transport(t);
 assert.throws(()=>c.prepare({token:token('operator','acme','alice',authority),connectorId:'local',method:'GET',path:'/api/secret',body:undefined}),/CONNECTOR_PATH_DENIED/);
});
test('a non-loopback origin is refused at configuration time',()=>{
 const authority=createPrincipalAuthority({key});
 assert.throws(()=>createConnectorTransport({mode:'loopback-rehearsal',origins:[{id:'x',origin:'https://example.test',paths:['/']}],authority,fetchImpl:async()=>new Response('{}')}),/CONNECTOR_ORIGIN_DENIED/);
 authority.close();
});
test('the transport is locked by default',()=>{
 const authority=createPrincipalAuthority({key});
 assert.throws(()=>createConnectorTransport({origins,authority,fetchImpl:async()=>new Response('{}')}),/CONNECTOR_TRANSPORT_LOCKED/);
 authority.close();
});
test('a caller without the capability is denied',async t=>{
 const {c,authority}=transport(t);
 assert.throws(()=>c.prepare({token:token('assistant','acme','alice',authority),connectorId:'local',method:'POST',path:'/api/values',body:{a:1}}),/CAPABILITY_DENIED/);
});
test('another tenant cannot execute the prepared request',async t=>{
 const {c,authority}=transport(t);
 const run=c.prepare({token:token('specialist','acme','alice',authority),connectorId:'local',method:'POST',path:'/api/values',body:{a:1}});
 await assert.rejects(()=>c.execute({token:token('specialist','other','alice',authority),id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_SCOPE_DENIED/);
});
test('an expired review is refused',async t=>{
 let now=1000;
 const authority2=createPrincipalAuthority({key,clock:()=>now});
 const c=createConnectorTransport({mode:'loopback-rehearsal',origins,authority:authority2,clock:()=>now,fetchImpl:async()=>respond({})});
 const token_=authority2.issue({sub:'alice',tenant:'acme',role:'operator',ttlMs:400000}).token;
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 now=1000+300001;
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_RUN_EXPIRED/);
 authority2.close();
});
test('a repeated call returns the first receipt without a second request',async t=>{
 const {c,calls,authority}=transport(t);
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 const done=await c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash});
 const again=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 assert.equal(again.id,run.id);
 const replay=await c.execute({token:token_,id:again.id,reviewHash:again.reviewHash,confirmation:'APPROVE '+again.reviewHash});
 assert.equal(replay.result.responseHash,done.result.responseHash);
 assert.equal(calls.length,1);
});
test('a non-json response is refused',async t=>{
 const {c,authority}=transport(t,{fetchImpl:async()=>new Response('not json',{status:200})});
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_RESPONSE_INVALID/);
});
test('an error status is refused',async t=>{
 const {c,authority}=transport(t,{fetchImpl:async()=>respond({error:'nope'},{status:500})});
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_RESPONSE_STATUS/);
});
test('an oversized response is refused',async t=>{
 const {c,authority}=transport(t,{fetchImpl:async()=>respond('x'.repeat(5000))},{maxBytes:1024});
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_RESPONSE_LIMIT/);
});
test('a transport failure is contained',async t=>{
 const {c,authority}=transport(t,{fetchImpl:async()=>{throw new Error('socket closed');}});
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_TRANSPORT_FAILED/);
});
test('a prepared request can be cancelled',async t=>{
 const {c,calls,authority}=transport(t);
 const token_=token('operator','acme','alice',authority);
 const run=c.prepare({token:token_,connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 assert.equal(c.cancel(token_,run.id).state,'cancelled');
 await assert.rejects(()=>c.execute({token:token_,id:run.id,reviewHash:run.reviewHash,confirmation:'APPROVE '+run.reviewHash}),/CONNECTOR_RUN_INACTIVE/);
 assert.equal(calls.length,0);
});
test('two principals in the same scope cannot collapse into one request',async t=>{
 const {c,authority}=transport(t);
 const first=c.prepare({token:token('operator','acme','alice',authority),connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 const secondToken=token('operator','acme','alice',authority);
 assert.throws(()=>c.prepare({token:secondToken,connectorId:'local',method:'GET',path:'/api/values',body:undefined}),/CONNECTOR_EVENT_CONFLICT/);
 assert.ok(first.reviewHash);
});
test('a different path is a different request',async t=>{
 const {c,authority}=transport(t,{origins:[{id:'local',origin:'http://127.0.0.1:9911',paths:['/api/values','/api/other']}]});
 const first=c.prepare({token:token('operator','acme','alice',authority),connectorId:'local',method:'GET',path:'/api/values',body:undefined});
 const second=c.prepare({token:token('operator','acme','alice',authority),connectorId:'local',method:'GET',path:'/api/other',body:undefined});
 assert.notEqual(first.id,second.id);
 assert.notEqual(first.idempotencyKey,second.idempotencyKey);
});
test('a path under a declared path is not a declared path',async t=>{
 const {c,authority}=transport(t);
 assert.throws(()=>c.prepare({token:token('operator','acme','alice',authority),connectorId:'local',method:'GET',path:'/api/values/other',body:undefined}),/CONNECTOR_PATH_DENIED/);
});
test('the catalog exposes only registered origins',t=>{
 const {c,authority}=transport(t);
 assert.deepEqual(c.catalog().map(x=>x.id),['local']);
 assert.deepEqual(c.catalog()[0].paths,['/api/values']);
});
