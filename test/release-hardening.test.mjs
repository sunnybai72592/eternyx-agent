import test from 'node:test';import assert from 'node:assert/strict';
import {startLocalWeb} from '../src/local-web.mjs';
test('loopback denies forwarding, deep JSON and prototype keys before dispatch',async t=>{
 const w=await startLocalWeb({port:0});t.after(()=>w.close());const {token}=await(await fetch(w.origin+'/api/session')).json();
 const post=(body,headers={})=>fetch(w.origin+'/api/operations/catalog',{method:'POST',headers:{Origin:w.origin,'X-Eternyx-Token':token,'Content-Type':'application/json',...headers},body});
 for(const h of [{Forwarded:'for=127.0.0.1'},{'X-Forwarded-Host':'example.test'},{Via:'1.1 proxy'}])assert.equal((await post('{}',h)).status,403);
 const deep=await post('{"a":'.repeat(40)+'0'+'}'.repeat(40));assert.equal(deep.status,400);assert.equal((await deep.json()).error,'JSON_COMPLEXITY_LIMIT');
 const key=await post('{"__proto__":{}}');assert.equal(key.status,400);assert.equal((await key.json()).error,'JSON_KEY_DENIED');
 assert.equal((await post('{}')).status,200);
 const page=await fetch(w.origin);assert.match(page.headers.get('permissions-policy'),/camera=\(\)/);
});
