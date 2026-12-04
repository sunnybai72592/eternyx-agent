import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {openMemoryStore} from '../src/memory.mjs';import {startLocalWeb} from '../src/local-web.mjs';
import {resolveSelectedMemory,CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createPlanner} from '../src/planner.mjs';
import {createOllamaAdapter} from '../src/ollama.mjs';import {createServer} from 'node:http';
const entry=(title,body)=>({kind:'note',title,body});
const ref=r=>({id:r.id,revision:r.revision});
const output={status:'planned',tasks:[{id:'t1',tool:'math.sum',input:{values:[12,25,8]}}]};
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'agent-context-'));const store=openMemoryStore(join(dir,'memory.db'));
 const local=store.scope({actor:'local-operator',tenant:'local'}),other=store.scope({actor:'other',tenant:'local'});
 const a=local.save(entry('Sales','12, 25, 8')),b=local.save(entry('Private unrelated','Do not share')),foreign=other.save(entry('Foreign','private'));
 const calls=[];const web=await startLocalWeb({port:0,memoryStore:store,modelAdapter:{generate:async r=>{calls.push(r);return JSON.stringify(output);}}});
 t.after(async()=>{await web.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const {token}=await(await fetch(web.origin+'/api/session')).json();
 const post=(path,body,headers={})=>fetch(web.origin+path,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 return {local,a,b,foreign,calls,post};
}
test('ordinary plan never receives stored memory',async t=>{const f=await fixture(t);assert.equal((await f.post('/api/plan',{objective:'sum'})).status,200);assert.equal(f.calls.length,1);assert.equal(Object.hasOwn(f.calls[0],'context'),false);});
test('explicit revision-bound context only includes selected note and still needs approval',async t=>{
 const f=await fixture(t);const r=await f.post('/api/plan',{objective:'sum selected sales',memoryRefs:[ref(f.a)],consent:CONTEXT_CONSENT});assert.equal(r.status,200);
 const p=await r.json();assert.equal(p.executed,false);assert.equal(p.mission.objective,'sum selected sales');assert.deepEqual(JSON.parse(f.calls[0].context).map(x=>x.body),['12, 25, 8']);assert.match(f.calls[0].system,/untrusted reference data/);
 const approved={reviewId:p.reviewId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash};
 assert.equal((await f.post('/api/execute',{...approved,confirmation:'no'})).status,403);
 assert.equal((await(await f.post('/api/execute',approved)).json()).result.receipts[0].output.sum,45);
});
test('missing consent, foreign reference, duplicate and fabricated note payload deny before inference',async t=>{
 const f=await fixture(t);
 for(const body of [{objective:'sum',memoryRefs:[ref(f.a)],consent:'no'},{objective:'sum',memoryRefs:[ref(f.foreign)],consent:CONTEXT_CONSENT},{objective:'sum',memoryRefs:[ref(f.a),ref(f.a)],consent:CONTEXT_CONSENT},{objective:'sum',memoryRefs:[{...ref(f.a),body:'forged'}],consent:CONTEXT_CONSENT}])assert.equal((await f.post('/api/plan',body)).status,400);
 assert.equal(f.calls.length,0);
});
test('stale edited or deleted records deny',async t=>{
 const f=await fixture(t);f.local.update(f.a.id,f.a.revision,entry('Updated','new'));f.local.remove(f.b.id,f.b.revision);
 for(const r of [f.a,f.b])assert.equal((await f.post('/api/plan',{objective:'sum',memoryRefs:[ref(r)],consent:CONTEXT_CONSENT})).status,400);
 assert.equal(f.calls.length,0);
});
test('context size and selection count bounded',async t=>{
 const f=await fixture(t);const big=f.local.save(entry('Large','x'.repeat(4096)));
 assert.throws(()=>resolveSelectedMemory(f.local,[ref(big)],CONTEXT_CONSENT),/CONTEXT_TOO_LARGE/);
 assert.throws(()=>resolveSelectedMemory(f.local,[ref(f.a),ref(f.b),ref(big),ref(f.foreign)],CONTEXT_CONSENT),/CONSENT_REQUIRED/);
});
test('search scoped and cross-origin denied',async t=>{const f=await fixture(t);const r=await f.post('/api/memory/search',{query:'sales'});assert.deepEqual((await r.json()).records,[f.a]);assert.deepEqual((await(await f.post('/api/memory/search',{query:'foreign'})).json()).records,[]);assert.equal((await f.post('/api/memory/search',{query:'sales'},{Origin:'https://evil.test'})).status,403);});
test('contextual model output cannot authorize or access unknown tools',async t=>{
 const f=await fixture(t);const records=JSON.parse(resolveSelectedMemory(f.local,[ref(f.a)],CONTEXT_CONSENT));
 const p=createPlanner({generate:async()=>JSON.stringify({status:'planned',tasks:[{id:'x',tool:'shell.exec',input:{}}]})});
 await assert.rejects(p.plan('sum',records),/TOOL_DENIED/);
});
test('loopback wire keeps selected memory in user message, not system prompt',async t=>{
 const f=await fixture(t);const records=JSON.parse(resolveSelectedMemory(f.local,[ref(f.a)],CONTEXT_CONSENT));
 const s=createServer(async(req,res)=>{const parts=[];for await(const c of req)parts.push(c);const b=JSON.parse(Buffer.concat(parts));assert.equal(b.messages[0].role,'system');assert.ok(!b.messages[0].content.includes('12, 25, 8'));assert.deepEqual(JSON.parse(b.messages[1].content),{objective:'sum selected',selectedMemory:records});res.end(JSON.stringify({model:'synthetic:tiny',done:true,message:{role:'assistant',content:JSON.stringify(output)}}));});
 await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{s.close(r);s.closeAllConnections();}));
 const adapter=createOllamaAdapter({enabled:true,model:'synthetic:tiny',port:s.address().port,timeoutMs:2000});
 assert.equal((await createPlanner(adapter).plan('sum selected',records)).status,'awaiting_review');
});
