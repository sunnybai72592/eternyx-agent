import test from 'node:test';import assert from 'node:assert/strict';
import {createEngineeringWorkspace,ENGINEERING_CONSENT} from '../src/engineering-workspace.mjs';
import {createOllamaAdapter} from '../src/ollama.mjs';import {createServer} from 'node:http';
const files=[{path:'src/app.js',content:'export const count = 1;\n'},{path:'web/style.css',content:'body { color: black; }'},{path:'docs/notes.md',content:'Unrelated private fixture'}];
const proposal={changes:[{path:'src/app.js',content:'export const count = 2;\n'},{path:'web/style.css',content:'body { color: blue; }'}]};
const request={objective:'Update count and color',paths:['src/app.js','web/style.css'],consent:ENGINEERING_CONSENT};
const make=(opts={})=>createEngineeringWorkspace({mode:'local-rehearsal',files,adapter:{generate:async()=>JSON.stringify(proposal)},...opts});
const approval=p=>({id:p.review.id,reviewHash:p.review.reviewHash,confirmation:'APPROVE '+p.review.reviewHash});
test('default locked and invalid virtual paths denied without model call',()=>{
 assert.throws(()=>createEngineeringWorkspace(),/LOCKED/);
 for(const path of ['../src/app.js','src/../app.js','C:/src/app.js','src/.env.js','src/token.js','src/config.json','src/credentials.js','src\\\\app.js','package.json','.github/workflows/ci.yml'])assert.throws(()=>make({files:[{path,content:'{}'}]}),/INVALID_SOURCE_FILE/);
 assert.throws(()=>make({files:[files[0],{...files[0],path:'src/APP.js'}]}),/DUPLICATE_SOURCE_PATH/);
});
test('only explicitly selected files reach model, full project never sent',async()=>{
 let seen;const w=make({adapter:{generate:async r=>{seen=r;return JSON.stringify(proposal);}}});
 const p=await w.propose(request);assert.equal(p.state,'awaiting_review');assert.equal(p.executed,false);
 assert.deepEqual(JSON.parse(seen.projectContext).map(f=>f.path),request.paths);assert.ok(!seen.system.includes(files[0].content));assert.ok(!seen.projectContext.includes('Unrelated private fixture'));
 assert.equal(w.inspect('src/app.js').content,files[0].content);
});
test('consent, source scope and size enforced before inference',async()=>{
 let calls=0;const w=make({adapter:{generate:async()=>{calls++;return '{}';}}});
 for(const body of [{...request,consent:'yes'},{...request,paths:['../x.js']},{...request,paths:['src/app.js','src/app.js']},{...request,paths:[]},{...request,paths:['src/app.js'],extra:true}])await assert.rejects(w.propose(body),/INVALID_ENGINEERING_REQUEST|SOURCE_NOT_FOUND/);
 const large=make({files:[{path:'src/app.js',content:'x'.repeat(4096)}],adapter:{generate:async()=>{calls++;}}});await assert.rejects(large.propose({...request,paths:['src/app.js']}),/SOURCE_CONTEXT_TOO_LARGE/);assert.equal(calls,0);
});
test('atomic exact review apply to virtual files only, replay denied',async()=>{
 const w=make(),p=await w.propose(request);const a=approval(p);
 assert.throws(()=>w.apply({...a,confirmation:'yes'}),/APPROVAL_REQUIRED/);
 assert.throws(()=>w.apply({...a,reviewHash:'wrong'}),/APPROVAL_REQUIRED/);
 p.review.manifest.changes[0].after='forged';
 const r=w.apply(a);assert.equal(r.state,'applied_to_virtual_workspace');assert.equal(r.revision,2);assert.equal(r.codeExecuted,false);assert.equal(r.repositoryWritten,false);
 assert.deepEqual(w.exportProject().files,[...proposal.changes,files[2]]);assert.throws(()=>w.apply(a),/APPROVAL_REQUIRED/);
});
test('unselected path, duplicate changes, extra fields and invalid JSON deny all changes',async()=>{
 for(const changes of [[{path:'docs/notes.md',content:'overwrite'}],[proposal.changes[0],proposal.changes[0]],[{...proposal.changes[0],command:'run'}],[{path:'src/app.js',content:files[0].content}]]){
  const w=make({adapter:{generate:async()=>JSON.stringify({changes})}});await assert.rejects(w.propose(request),/CHANGE_DENIED|INVALID_SOURCE_FILE/);assert.equal(w.snapshot().review,null);assert.deepEqual(w.exportProject().files,files);
 }
 const w=make({files:[{path:'src/data.json',content:'{}'}],adapter:{generate:async()=>JSON.stringify({changes:[{path:'src/data.json',content:'not JSON'}]})}});
 await assert.rejects(w.propose({...request,paths:['src/data.json']}),/INVALID_JSON_SOURCE/);
});
test('expiry, cancellation and replacement invalidate review',async()=>{
 let time=100;const w=make({clock:()=>time});const a=await w.propose(request);time+=300000;assert.throws(()=>w.apply(approval(a)),/REVIEW_EXPIRED/);
 const b=await w.propose(request);w.cancel(b.review.id);assert.throws(()=>w.apply(approval(b)),/APPROVAL_REQUIRED/);
 const c=await w.propose(request),d=await w.propose(request);assert.throws(()=>w.apply(approval(c)),/APPROVAL_REQUIRED/);assert.equal(w.apply(approval(d)).revision,2);
});
test('single model request at a time and failure releases admission',async()=>{
 let release;const w=make({adapter:{generate:()=>new Promise(r=>{release=r;})}});const p=w.propose(request);
 await assert.rejects(w.propose(request),/ENGINEERING_BUSY/);assert.throws(()=>w.apply({}),/ENGINEERING_BUSY/);release('bad');await assert.rejects(p,/INVALID_ENGINEERING_RESPONSE/);
 const q=w.propose(request);release(JSON.stringify({changes:[]}));assert.deepEqual(await q,{state:'no_changes',executed:false});assert.equal(w.snapshot().busy,false);
});
test('input and exported copies cannot mutate workspace',()=>{
 const input=structuredClone(files),w=make({files:input});input[0].content='changed';const exported=w.exportProject();exported.files[0].content='changed again';assert.equal(w.inspect('src/app.js').content,files[0].content);
});
test('loopback Ollama receives selected source as user data only',async t=>{
 const server=createServer(async(req,res)=>{const parts=[];for await(const c of req)parts.push(c);const b=JSON.parse(Buffer.concat(parts));assert.equal(req.url,'/api/chat');assert.equal(b.messages[0].role,'system');assert.ok(!b.messages[0].content.includes(files[0].content));assert.deepEqual(JSON.parse(b.messages[1].content).selectedSource.map(x=>x.path),request.paths);res.end(JSON.stringify({model:'synthetic:tiny',done:true,message:{role:'assistant',content:JSON.stringify(proposal)}}));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
 const w=make({adapter:createOllamaAdapter({enabled:true,model:'synthetic:tiny',port:server.address().port,timeoutMs:2000})});assert.equal((await w.propose(request)).state,'awaiting_review');
});
