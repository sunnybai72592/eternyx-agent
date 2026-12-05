import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,realpathSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {openMemoryStore} from '../src/memory.mjs';
import {openDurableSpecialistMissions,openDurableAdaptiveMissions,verifyDurableSpecialistResult,SPECIALIST_RETENTION_CONSENT} from '../src/durable-knowledge-missions.mjs';
import {openSpecialistDeliverables} from '../src/adaptive-deliverables.mjs';
const scope={actor:'operator',tenant:'local'};
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const publish=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'specialist-durable-')),path=join(dir,'missions.sqlite'),memoryPath=join(dir,'memory.sqlite'),root=join(dir,'out'),ledgerPath=join(dir,'ledger.sqlite');
 mkdirSync(root,{mode:0o700});const memoryStore=openMemoryStore(memoryPath),memory=memoryStore.scope(scope),handles=[];let time=1000;
 const save=(title,body,kind='note')=>memory.save({title,body,kind});
 const a=save('Numbers','{"type":"integer-series","unit":"items","values":[3,7]}','knowledge'),b=save('Table','{"type":"integer-table","columns":["units"],"rows":[[2],[5]]}','knowledge'),notes=['one','two','three'].map(s=>save(s,s));
 const candidate=(id,goal,records,cost,value,required=false,dependsOn=[])=>({id,goal,refs:records.map(({id,revision})=>({id,revision})),query:null,cost,value,required,dependsOn});
 const input={eventId:'mission',objective:'Resource-aware review',candidates:[candidate('a','numeric_summary',[a],1,2,true),candidate('b','column_totals',[b],2,5,false,['a']),candidate('c','text_profile',notes,2,10,false,['a'])],policy:{budget:5,taskLimit:3,specialistLimits:{quantitative:8,tabular:8,linguistic:8}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE',retentionConsent:SPECIALIST_RETENTION_CONSENT};
 const open=(s=scope)=>{const h=openDurableSpecialistMissions(path,{mode:'offline-review',memoryStore,scope:s,clock:()=>time});handles.push(h);return h;};
 const report=()=>{const h=openSpecialistDeliverables(ledgerPath,{mode:'local-rehearsal',root,scope,memoryStore,missionPath:path,allowedFiles:['report.json'],clock:()=>time});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 return {path,memoryPath,memoryStore,memory,notes,input,root,open,report,advance:n=>time+=n};
}
test('retention consent is required and invalid portfolios do not consume capacity',t=>{
 const f=fixture(t),h=f.open(),{retentionConsent,...input}=f.input;
 assert.throws(()=>h.prepare(input),/RETENTION_CONSENT_REQUIRED/);
 assert.throws(()=>h.prepare({...f.input,policy:{...f.input.policy,budget:0}}),/NOT_EXECUTABLE/);assert.deepEqual(h.list(),[]);
});
test('specialist database identity and scope reject other stores',t=>{
 const f=fixture(t);f.open();
 assert.throws(()=>openDurableAdaptiveMissions(f.path,{mode:'offline-review',scope,memoryStore:f.memoryStore}),/FOREIGN_DB/);
 assert.throws(()=>f.open({actor:'other',tenant:'local'}),/SCOPE/);
 assert.throws(()=>openDurableSpecialistMissions(),/LOCKED/);
});
test('persistent review and exact selected worker result survive reopen',async t=>{
 const f=fixture(t),a=f.open(),p=a.prepare(f.input);assert.deepEqual(p.manifest.mission.decision.best.selected,['a','b']);a.close();
 const h=f.open();assert.deepEqual(h.inspect(p.eventId),p);await assert.rejects(h.execute({...approve(p),confirmation:'no'}),/APPROVAL/);
 const r=await h.execute(approve(p));assert.equal(r.state,'completed');assert.equal(r.result.missionResult.allocation.tasks,2);assert.ok(verifyDurableSpecialistResult(r.manifest,r.result));h.close();
 const b=f.open();assert.deepEqual(b.inspect(p.eventId),r);await assert.rejects(b.execute(approve(p)),/INACTIVE/);
});
test('live claim excludes concurrent execution and recovery',async t=>{
 const f=fixture(t),a=f.open(),b=f.open(),p=a.prepare(f.input),q=b.prepare({...f.input,eventId:'second'});
 const pending=a.execute(approve(p));assert.equal(b.inspect(p.eventId).state,'running');
 await assert.rejects(b.execute(approve(q)),/BUSY/);
 assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 assert.equal((await pending).state,'completed');
});
test('actual interrupted subprocess requires explicit recovery and never retries event',async t=>{
 const f=fixture(t),h=f.open(),p=h.prepare(f.input);
 const source='import {openMemoryStore} from '+JSON.stringify(new URL('../src/memory.mjs',import.meta.url).href)+';import {openDurableSpecialistMissions} from '+JSON.stringify(new URL('../src/durable-knowledge-missions.mjs',import.meta.url).href)+';const m=openMemoryStore('+JSON.stringify(f.memoryPath)+');const h=openDurableSpecialistMissions('+JSON.stringify(f.path)+',{mode:"offline-review",scope:'+JSON.stringify(scope)+',memoryStore:m,clock:()=>1000});h.execute('+JSON.stringify(approve(p))+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 assert.equal(h.inspect(p.eventId).state,'running');assert.equal(h.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');await assert.rejects(h.execute(approve(p)),/INACTIVE/);
});
test('deferred source changes invalidate retained pending portfolio',async t=>{
 const f=fixture(t),h=f.open(),p=h.prepare(f.input);h.close();const n=f.notes[0];f.memory.update(n.id,n.revision,{kind:'note',title:n.title,body:'changed'});
 const d=await f.open().execute(approve(p));assert.equal(d.state,'invalidated');assert.equal(d.result,null);
});
test('historical verification remains distinct from current evidence and denies altered receipts',async t=>{
 const f=fixture(t),h=f.open(),r=await h.execute(approve(h.prepare(f.input)));assert.equal(r.state,'completed');
 assert.equal(h.assess(r.eventId).currentEvidence,'matches_reviewed_inputs');
 const n=f.notes[0];f.memory.update(n.id,n.revision,{kind:'note',title:n.title,body:'changed'});
 assert.deepEqual(h.verifyReceipt(r.eventId,r.result),{historical:true,currentEvidence:'stale_or_unavailable',executionAuthorized:false});
 const fake=structuredClone(r.result);fake.missionResult.allocation.value=99;assert.equal(h.verifyReceipt(r.eventId,fake).historical,false);
});
test('durable expiry and cancellation are terminal, including clock rollback',async t=>{
 const f=fixture(t),h=f.open(),p=h.prepare(f.input),q=h.prepare({...f.input,eventId:'cancel'});assert.equal(h.cancel(q.eventId).state,'cancelled');
 f.advance(300000);await assert.rejects(h.execute(approve(p)),/INACTIVE/);h.close();f.advance(-1);const b=f.open();assert.throws(()=>b.inspect(p.eventId),/INVALID_CLOCK/);f.advance(1);assert.equal(b.inspect(p.eventId).state,'expired');
});
test('report publication survives restart with explicit renewed preparation and separate approval',{skip:typeof process.getuid!=='function'},async t=>{
 const f=fixture(t),h=f.open(),r=await h.execute(approve(h.prepare(f.input)));assert.equal(r.state,'completed');h.close();
 const a=f.report(),req={missionEventId:r.eventId,eventId:'publish',file:'report.json'},v=a.preparePublication(scope,req);assert.equal(existsSync(join(f.root,'report.json')),false);a.close();
 const b=f.report();assert.throws(()=>b.publish(scope,publish(v.record)),/FRESH_REVIEW_REQUIRED/);
 const same=b.preparePublication(scope,req);assert.deepEqual(same,v);const d=b.publish(scope,publish(v.record));assert.equal(d.record.state,'completed');assert.deepEqual(JSON.parse(readFileSync(join(f.root,'report.json'),'utf8')),v.report);b.close();
 const c=f.report();assert.deepEqual(c.inspectPublication(scope,v.record.id),d);assert.equal(c.verifyPublication(scope,v.record.id,d.record.result),true);
 assert.equal(c.verifyMissionReceipt(scope,r.eventId,r.result).historical,true);
});
test('create-only report preserves file appearing after review',{skip:typeof process.getuid!=='function'},async t=>{
 const f=fixture(t),h=f.report(),p=h.prepareMission(scope,f.input),r=await h.executeMission(scope,approve(p));assert.equal(r.state,'completed');
 const v=h.preparePublication(scope,{missionEventId:r.eventId,eventId:'publish',file:'report.json'});writeFileSync(join(f.root,'report.json'),'preserve');
 const d=h.publish(scope,publish(v.record));assert.equal(d.record.state,'uncertain');assert.equal(d.record.result,null);assert.equal(readFileSync(join(f.root,'report.json'),'utf8'),'preserve');
 assert.equal(h.verifyPublication(scope,v.record.id,d.record.result),false);
 assert.deepEqual(h.observe(scope,v.record.id,'OBSERVE_WITHOUT_RETRY'),{id:v.record.id,ledgerState:'uncertain',observation:'different-bytes',provesPublication:false,retried:false});
 assert.throws(()=>h.publish(scope,publish(v.record)),/INACTIVE/);assert.equal(readFileSync(join(f.root,'report.json'),'utf8'),'preserve');
});
