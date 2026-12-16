import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startPreviewRuntime} from '../src/preview-runtime.mjs';

// The runtime is a service, not a script: something in front of it asks
// whether it is alive and whether it is ready, and every request it answers
// is a record somebody can find again. These are the checks a deployment
// makes before it sends a person to the thing.
async function startService(t,{withAgent=true}={}){
 const dir=mkdtempSync(join(tmpdir(),'eternyx-service-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const records=[];
 const runtime=await startPreviewRuntime({
  port:0,host:'127.0.0.1',
  accountsPath:join(dir,'accounts.sqlite'),
  museThreadsPath:withAgent?join(dir,'muse-threads.sqlite'):null,
  museMemoryPath:withAgent?join(dir,'muse-memory.sqlite'):null,
  logger:record=>records.push(record)
 });
 t.after(()=>runtime.close());
 return {runtime,records};
}
const get=async(origin,route)=>{
 const response=await fetch(origin+route);
 return {status:response.status,headers:response.headers,body:await response.json()};
};

test('the service says it is alive and what it can do',async t=>{
 const {runtime}=await startService(t);
 const health=await get(runtime.origin,'/api/health');
 assert.equal(health.status,200);
 assert.equal(health.body.status,'ok');
 assert.equal(health.body.service,'eternyx-preview');
 assert.equal(typeof health.body.uptimeMs,'number');
 // It says what it can do, and nothing that is not its own business.
 assert.equal(health.body.agent.planner,'off');
 assert.equal(health.body.agent.threads,true);
 assert.equal(health.body.stores.accounts,true);
 // A health answer is not a place to leak a key, a path or an account.
 const text=JSON.stringify(health.body);
 for(const secret of ['apiKey','password','salt','hash','sqlite','/tmp']){
  assert.equal(text.includes(secret),false,'the health answer mentions '+secret);
 }
});

test('the service says whether it is ready for work',async t=>{
 const ready=await startService(t);
 const answer=await get(ready.runtime.origin,'/api/ready');
 assert.equal(answer.status,200);
 assert.equal(answer.body.status,'ready');
 // Without the agent's own store the service cannot do the job it was
 // started for, and it says so rather than pretending to be ready.
 const bare=await startService(t,{withAgent:false});
 const refused=await get(bare.runtime.origin,'/api/ready');
 assert.equal(refused.status,503);
 assert.equal(refused.body.status,'not-ready');
 assert.ok(refused.body.reason);
});

test('every request is identified and recorded',async t=>{
 const {runtime,records}=await startService(t);
 const first=await get(runtime.origin,'/api/health');
 const second=await get(runtime.origin,'/api/health');
 const firstId=first.headers.get('x-request-id');
 const secondId=second.headers.get('x-request-id');
 // The id is in the reply, so a person's report can be matched to one
 // request, and two requests never share it.
 assert.ok(firstId);
 assert.ok(secondId);
 assert.notEqual(firstId,secondId);
 // The record names the request, the route, the status and the time.
 const record=records.find(r=>r.requestId===firstId);
 assert.ok(record,'the request was not recorded');
 assert.equal(record.event,'request');
 assert.equal(record.method,'GET');
 assert.equal(record.path,'/api/health');
 assert.equal(record.status,200);
 assert.equal(typeof record.durationMs,'number');
 // The record carries no body, no account and no key.
 const text=JSON.stringify(record);
 for(const secret of ['apiKey','password','email','sqlite']){
  assert.equal(text.includes(secret),false,'the record mentions '+secret);
 }
});
