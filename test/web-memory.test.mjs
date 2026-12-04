import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {startLocalWeb} from '../src/local-web.mjs';import {openMemoryStore} from '../src/memory.mjs';import {normalizeHistory,appendHistory} from '../web/history.js';
test('history bounds, roles and invalid input',()=>{assert.deepEqual(normalizeHistory(null),[]);let history=[];for(let i=0;i<30;i++)history=appendHistory(history,'user','message '+i);assert.equal(history.length,20);assert.equal(history[0].text,'message 10');assert.deepEqual(normalizeHistory([{role:'system',text:'inject'},{role:'user',text:'x'.repeat(2001)},{role:'assistant',text:'hello',extra:'ignored'}]),[{role:'assistant',text:'hello'}]);});
test('real SQLite memory persists across web restarts, denies cross-origin and stale deletion',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'agent-web-memory-'));let store,web;
 t.after(async()=>{if(web)await web.close();store?.close();rmSync(dir,{recursive:true,force:true});});
 const path=join(dir,'memory.db');
 async function start(){store=openMemoryStore(path);web=await startLocalWeb({port:0,memoryStore:store});const {token,memoryEnabled}=await(await fetch(web.origin+'/api/session')).json();assert.equal(memoryEnabled,true);return (route,body,headers={})=>fetch(web.origin+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:web.origin,'X-Eternyx-Token':token,...headers},body:JSON.stringify(body)});}
 let post=await start();const entry={kind:'note',title:'Test',body:'Synthetic private note'};
 assert.equal((await post('/api/memory/save',entry,{Origin:'https://evil.test'})).status,403);
 assert.equal((await post('/api/memory/save',{...entry,owner:'other'})).status,400);
 const r=await post('/api/memory/save',entry);assert.equal(r.status,200);const {record}=await r.json();
 await web.close();web=null;store.close();store=null;
 post=await start();assert.deepEqual((await(await post('/api/memory/list',{})).json()).records,[record]);
 assert.equal((await post('/api/memory/remove',{id:record.id,revision:2})).status,400);
 assert.equal((await post('/api/memory/remove',{id:record.id,revision:1})).status,200);
 assert.deepEqual((await(await post('/api/memory/list',{})).json()).records,[]);
});
