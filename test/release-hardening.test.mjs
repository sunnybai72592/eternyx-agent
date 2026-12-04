import test from 'node:test';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {DatabaseSync} from 'node:sqlite';
import {openObjectiveQueue} from '../src/objective-queue.mjs';import {startLocalWeb} from '../src/local-web.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('stored receipt with recomputed hashes but incorrect arithmetic fails closed',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'queue-integrity-')),path=join(dir,'q.sqlite');const store=openObjectiveQueue(path,{mode:'local-rehearsal'});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const q=store.scope({actor:'owner',tenant:'local'}),p=q.submitMission({eventId:'e',priority:1,mission:{objective:'sum',tasks:[{id:'t',tool:'math.sum',input:{values:[2,3]}}]}});
 q.approve({id:p.id,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});const r=await q.dispatchNext();assert.equal(r.state,'completed');
 const result=structuredClone(r.result);result.tasks[0].receipt.output.sum=999;result.tasks[0].receipt.outputHash=hash(result.tasks[0].receipt.output);delete result.resultHash;result.resultHash=hash(result);
 const db=new DatabaseSync(path);try{db.prepare('UPDATE objectives SET result=? WHERE id=?').run(JSON.stringify(result),p.id);}finally{db.close();}
 assert.throws(()=>q.inspect(p.id),/QUEUE_RESULT_INTEGRITY/);assert.throws(()=>q.list(),/QUEUE_RESULT_INTEGRITY/);
});
test('completed record without result and nonterminal record with result fail closed',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'queue-state-')),path=join(dir,'q.sqlite');const store=openObjectiveQueue(path,{mode:'local-rehearsal'});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const q=store.scope({actor:'owner',tenant:'local'}),p=q.submitMission({eventId:'e',priority:1,mission:{objective:'sum',tasks:[{id:'t',tool:'math.sum',input:{values:[2,3]}}]}});
 const db=new DatabaseSync(path);try{db.prepare("UPDATE objectives SET state='completed' WHERE id=?").run(p.id);assert.throws(()=>q.inspect(p.id),/QUEUE_RESULT_INTEGRITY/);db.prepare("UPDATE objectives SET state='awaiting_review',result='{}' WHERE id=?").run(p.id);assert.throws(()=>q.inspect(p.id),/QUEUE_RESULT_INTEGRITY/);}finally{db.close();}
});
test('loopback denies forwarding, deep JSON and prototype keys before dispatch',async t=>{
 const w=await startLocalWeb({port:0});t.after(()=>w.close());const {token}=await(await fetch(w.origin+'/api/session')).json();
 const post=(body,headers={})=>fetch(w.origin+'/api/operations/catalog',{method:'POST',headers:{Origin:w.origin,'X-Eternyx-Token':token,'Content-Type':'application/json',...headers},body});
 for(const h of [{Forwarded:'for=127.0.0.1'},{'X-Forwarded-Host':'example.test'},{Via:'1.1 proxy'}])assert.equal((await post('{}',h)).status,403);
 const deep=await post('{"a":'.repeat(40)+'0'+'}'.repeat(40));assert.equal(deep.status,400);assert.equal((await deep.json()).error,'JSON_COMPLEXITY_LIMIT');
 const key=await post('{"__proto__":{}}');assert.equal(key.status,400);assert.equal((await key.json()).error,'JSON_KEY_DENIED');
 assert.equal((await post('{}')).status,200);
 const page=await fetch(w.origin);assert.match(page.headers.get('permissions-policy'),/camera=\(\)/);
});
