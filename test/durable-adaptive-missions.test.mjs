import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {openMemoryStore} from '../src/memory.mjs';
import {openDurableAdaptiveMissions,openDurableKnowledgeMissions,verifyDurableAdaptiveResult} from '../src/durable-knowledge-missions.mjs';
import {openAdaptiveDeliverables} from '../src/adaptive-deliverables.mjs';
const scope={actor:'operator',tenant:'local'};
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const publishApproval=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'adaptive-durable-')),path=join(dir,'missions.sqlite'),memoryPath=join(dir,'memory.sqlite'),root=join(dir,'out'),ledgerPath=join(dir,'ledger.sqlite');
 mkdirSync(root,{mode:0o700});const memoryStore=openMemoryStore(memoryPath),memory=memoryStore.scope(scope),handles=[];let time=1000;
 const a=memory.save({kind:'knowledge',title:'Units',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const b=memory.save({kind:'note',title:'Stock',body:'stock checked'});
 const c=memory.save({kind:'note',title:'Other',body:'other'});
 const candidate=(id,goal,r,cost,value,required=false,dependsOn=[])=>({id,goal,refs:[{id:r.id,revision:r.revision}],query:null,cost,value,required,dependsOn});
 const input={eventId:'mission',objective:'Allocate resources',candidates:[candidate('a','numeric_summary',a,2,3,true),candidate('b','text_profile',b,3,8,false,['a']),candidate('c','text_profile',c,4,9)],budget:5,conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 const open=()=>{const h=openDurableAdaptiveMissions(path,{mode:'offline-review',memoryStore,scope,clock:()=>time});handles.push(h);return h;};
 const report=()=>{const h=openAdaptiveDeliverables(ledgerPath,{mode:'local-rehearsal',root,scope,memoryStore,missionPath:path,allowedFiles:['report.json'],clock:()=>time});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 return {path,memoryPath,memoryStore,memory,c,input,root,open,report,advance:n=>time+=n};
}
test('adaptive allocation and exact review survive reopen, selected workers execute once',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(f.input);assert.deepEqual(p.manifest.mission.selectedIds,['a','b']);a.close();
 const b=f.open();assert.deepEqual(b.inspect(p.eventId),p);const d=await b.execute(approve(p));assert.equal(d.state,'completed');assert.equal(d.result.missionResult.allocatedCost,5);assert.equal(d.result.missionResult.missionResult.tasks.length,2);assert.ok(verifyDurableAdaptiveResult(d.manifest,d.result));b.close();
 const c=f.open();assert.deepEqual(c.inspect(p.eventId),d);await assert.rejects(c.execute(approve(p)),/INACTIVE/);
});
test('nonexecutable allocation cannot create a durable approval and legacy store rejects adaptive DB',t=>{
 const f=fixture(t),q=f.open();assert.throws(()=>q.prepare({...f.input,budget:0}),/NOT_EXECUTABLE/);assert.deepEqual(q.list(),[]);
 assert.throws(()=>openDurableKnowledgeMissions(f.path,{mode:'offline-review',memoryStore:f.memoryStore,scope}),/FOREIGN_DB/);
});
test('deferred source changes invalidate persisted allocation',async t=>{
 const f=fixture(t),q=f.open(),p=q.prepare(f.input);q.close();f.memory.update(f.c.id,f.c.revision,{kind:'note',title:'Other',body:'changed'});const d=await f.open().execute(approve(p));assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('same-host crash recovery never reruns a claimed adaptive event',async t=>{
 const f=fixture(t),q=f.open(),p=q.prepare(f.input);
 const source='import {openMemoryStore} from '+JSON.stringify(new URL('../src/memory.mjs',import.meta.url).href)+';import {openDurableAdaptiveMissions} from '+JSON.stringify(new URL('../src/durable-knowledge-missions.mjs',import.meta.url).href)+';const m=openMemoryStore('+JSON.stringify(f.memoryPath)+');const q=openDurableAdaptiveMissions('+JSON.stringify(f.path)+',{mode:"offline-review",memoryStore:m,scope:'+JSON.stringify(scope)+',clock:()=>1000});q.execute('+JSON.stringify(approve(p))+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 assert.equal(q.inspect(p.eventId).state,'running');assert.equal(q.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');await assert.rejects(q.execute(approve(p)),/INACTIVE/);
 const next=q.prepare({...f.input,eventId:'fresh'});assert.equal((await q.execute(approve(next))).state,'completed');
});
test('durable completed adaptive mission supports separate publication review after restart',{skip:typeof process.getuid!=='function'},async t=>{
 const f=fixture(t),q=f.open(),p=q.prepare(f.input);const d=await q.execute(approve(p));assert.equal(d.state,'completed');q.close();
 const a=f.report(),proposal={missionEventId:p.eventId,eventId:'publish',file:'report.json'},v=a.preparePublication(scope,proposal);assert.equal(existsSync(join(f.root,'report.json')),false);a.close();
 const b=f.report();assert.throws(()=>b.publish(scope,publishApproval(v.record)),/FRESH_REVIEW_REQUIRED/);
 const same=b.preparePublication(scope,proposal);assert.deepEqual(same,v);
 assert.throws(()=>b.publish(scope,{...publishApproval(same.record),confirmation:'no'}),/APPROVAL/);
 const done=b.publish(scope,publishApproval(same.record));assert.equal(done.record.state,'completed');assert.deepEqual(JSON.parse(readFileSync(join(f.root,'report.json'),'utf8')),v.report);b.close();
 const c=f.report();assert.deepEqual(c.inspectPublication(scope,v.record.id),done);assert.equal(c.verifyPublication(scope,v.record.id,done.record.result),true);assert.equal(c.listMissions(scope).length,1);
});
test('expired durable review remains expired after denied approval and clock rollback',async t=>{
 const f=fixture(t),q=f.open(),p=q.prepare(f.input);f.advance(300000);await assert.rejects(q.execute(approve(p)),/INACTIVE/);q.close();f.advance(-1);
 const b=f.open();assert.throws(()=>b.inspect(p.eventId),/INVALID_CLOCK/);f.advance(1);assert.equal(b.inspect(p.eventId).state,'expired');
});
