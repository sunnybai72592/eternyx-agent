import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,realpathSync,chmodSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startLocalWeb} from '../src/local-web.mjs';
import {openMemoryStore} from '../src/memory.mjs';
const scope={actor:'local-operator',tenant:'local'};
async function fixture(t){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'specialist-browser-')),path=join(dir,'specialists.sqlite'),memory=openMemoryStore(join(dir,'memory.sqlite')),m=memory.scope(scope),a=m.save({kind:'note',title:'Synthetic note',body:'alpha beta gamma'}),foreign=memory.scope({actor:'other',tenant:'local'}).save({kind:'note',title:'Foreign',body:'private'});
 const input={eventId:'first',objective:'Local review',candidates:[{id:'text',goal:'text_profile',refs:[{id:a.id,revision:a.revision}],query:null,cost:1,value:1,required:true,dependsOn:[]}],policy:{budget:1,taskLimit:1,specialistLimits:{quantitative:0,tabular:0,linguistic:1}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 let web,token;const reopen=async()=>{web=await startLocalWeb({port:0,memoryStore:memory,specialistPath:path});token=(await(await fetch(web.origin+'/api/session')).json()).token;};
 await reopen();t.after(async()=>{try{await web.close();}finally{memory.close();rmSync(dir,{recursive:true,force:true});}});
 const raw=(action,body,headers={})=>fetch(web.origin+'/api/specialists/'+action,{method:'POST',headers:{Origin:web.origin,'X-Eternyx-Token':token,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 const post=async(action,body={})=>{const r=await raw(action,body),v=await r.json();assert.equal(r.status,200,JSON.stringify(v));return v;};
 const retain=async(input)=>{const p=await post('preview',{input});return post('retain',{input,reviewHash:p.reviewHash,confirmation:'RETAIN '+p.retentionHash});};
 return {path,input,m,a,foreign,raw,post,retain,restart:async()=>{await web.close();await reopen();},origin:()=>web.origin};
}
const supported=typeof process.getuid==='function';
const approve=(r,verb='APPROVE')=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:verb+' '+r.reviewHash});
test('specialist browser is disabled by default and page is local only',async t=>{
 const w=await startLocalWeb({port:0});t.after(()=>w.close());const s=await(await fetch(w.origin+'/api/session')).json();assert.equal(s.specialistsEnabled,false);
 const r=await fetch(w.origin+'/api/specialists/catalog',{method:'POST',headers:{Origin:w.origin,'X-Eternyx-Token':s.token,'Content-Type':'application/json'},body:'{}'});assert.equal(r.status,503);
 const page=await fetch(w.origin+'/specialists');assert.equal(page.status,200);assert.match(await page.text(),/Plan, allocate, verify/);assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
});
test('catalog, scoped metadata, preview and strict retention approval',{skip:!supported},async t=>{
 const f=await fixture(t);assert.equal(statSync(f.path).mode&0o077,0);assert.equal((await f.post('catalog')).specialists.length,3);
 const s=await f.post('sources');assert.deepEqual(s.records.map(r=>r.id),[f.a.id]);assert.equal(Object.hasOwn(s.records[0],'body'),false);
 const p=await f.post('preview',{input:f.input});assert.equal(p.retained,false);assert.deepEqual((await f.post('list')).records,[]);
 assert.equal((await f.raw('retain',{input:f.input,reviewHash:p.reviewHash,confirmation:'yes'})).status,400);
 assert.equal((await f.raw('preview',{input:{...f.input,candidates:[{...f.input.candidates[0],refs:[{id:f.foreign.id,revision:f.foreign.revision}]}]}})).status,400);
 const r=await f.retain(f.input);assert.equal(r.state,'awaiting_review');assert.equal(r.result,null);
});
test('durable review survives restart and executes selected worker once',{skip:!supported},async t=>{
 const f=await fixture(t),p=await f.retain(f.input);await f.restart();assert.deepEqual(await f.post('inspect',{eventId:p.eventId}),p);
 assert.equal((await f.raw('execute',{...approve(p),confirmation:'wrong'})).status,400);
 const d=await f.post('execute',approve(p));assert.equal(d.state,'completed');assert.equal(d.result.missionResult.missionResult.tasks[0].receipt.output.words,3);
 assert.equal((await f.post('verify',{eventId:p.eventId})).historical,true);assert.equal((await f.raw('execute',approve(p))).status,400);
});
test('stale preview and retained sources cannot silently authorize execution',{skip:!supported},async t=>{
 const f=await fixture(t),p=await f.post('preview',{input:f.input});const a=f.m.update(f.a.id,f.a.revision,{kind:'note',title:'Synthetic note',body:'changed'});
 assert.equal((await f.raw('retain',{input:f.input,reviewHash:p.reviewHash,confirmation:'RETAIN '+p.retentionHash})).status,400);
 const input=structuredClone(f.input);input.candidates[0].refs=[{id:a.id,revision:a.revision}];const r=await f.retain(input);f.m.update(a.id,a.revision,{kind:'note',title:a.title,body:'again'});
 assert.equal((await f.post('assess',{eventId:r.eventId})).currentEvidence,'stale_or_unavailable');assert.equal((await f.post('execute',approve(r))).state,'invalidated');
});
test('cancel/recovery confirmation and request boundaries fail closed',{skip:!supported},async t=>{
 const f=await fixture(t),r=await f.retain(f.input);assert.equal((await f.raw('cancel',approve(r))).status,400);assert.equal((await f.raw('recover',approve(r,'RECOVER'))).status,400);
 assert.equal((await f.raw('list',{}, {Origin:'https://example.test'})).status,403);assert.equal((await f.raw('list',{}, {'X-Eternyx-Token':'wrong'})).status,403);
 assert.equal((await f.raw('list',{}, {'X-Forwarded-Host':'example.test'})).status,403);assert.equal((await f.raw('shell',{})).status,404);
 assert.equal((await f.post('cancel',approve(r,'CANCEL'))).state,'cancelled');assert.equal((await f.raw('execute',approve(r))).status,400);
});
