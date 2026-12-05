import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openMemoryStore} from '../src/memory.mjs';
import {openKnowledgeDeliverables} from '../src/knowledge-deliverables.mjs';
const scope={actor:'owner',tenant:'local'},other={actor:'other',tenant:'local'};
const supported=typeof process.getuid==='function';
const approveMission=r=>({eventId:r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const approve=r=>({id:r.id,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'knowledge-report-')),root=join(dir,'out'),path=join(dir,'ledger.sqlite');
 mkdirSync(root,{mode:0o700});
 const memoryStore=openMemoryStore(join(dir,'memory.sqlite')),memory=memoryStore.scope(scope),handles=[];
 const a=memory.save({kind:'knowledge',title:'Inventory',body:'{"type":"integer-series","unit":"items","values":[3,7]}'});
 const b=memory.save({kind:'note',title:'Stock',body:'stock checked'});
 const input={eventId:'mission',objective:'Inventory evidence review',objectives:[{id:'units',goal:'numeric_summary',refs:[{id:a.id,revision:a.revision}],query:null,dependsOn:[]},{id:'stock',goal:'literal_search',refs:[{id:b.id,revision:b.revision}],query:'stock',dependsOn:['units']}],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 const open=()=>{const h=openKnowledgeDeliverables(path,{mode:'local-rehearsal',root,scope,memoryStore,allowedFiles:['report.json','other.json']});handles.push(h);return h;};
 t.after(()=>{for(const h of handles)h.close();memoryStore.close();rmSync(dir,{recursive:true,force:true});});
 return {open,path,root,memory,a,b,input};
}
const proposal=(eventId='publish',file='report.json')=>({missionEventId:'mission',eventId,file});
async function computed(h,input){const r=h.prepareMission(scope,input),done=await h.executeMission(scope,approveMission(r));assert.equal(done.state,'completed',done.error);return done;}
test('real multi-objective knowledge mission publishes exact verified evidence only after two approvals',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open(),p=h.prepareMission(scope,f.input);
 assert.throws(()=>h.preparePublication(scope,proposal()),/MISSION_REQUIRED/);
 await assert.rejects(h.executeMission(scope,{...approveMission(p),confirmation:'wrong'}),/APPROVAL_REQUIRED/);
 const done=await h.executeMission(scope,approveMission(p));assert.equal(done.state,'completed');
 const v=h.preparePublication(scope,proposal());assert.equal(v.report.missionResult.tasks[0].receipt.output.sum,10);assert.equal(v.report.missionResult.tasks[1].receipt.output.count,1);
 assert.equal(v.report.historicalSnapshot,true);assert.equal(existsSync(join(f.root,'report.json')),false);
 assert.throws(()=>h.publish(scope,{...approve(v.record),confirmation:'wrong'}),/APPROVAL/);
 const r=h.publish(scope,approve(v.record));assert.equal(r.record.state,'completed');assert.deepEqual(JSON.parse(readFileSync(join(f.root,'report.json'),'utf8')),v.report);
 assert.equal(h.verifyPublication(scope,r.record.id,r.record.result),true);assert.throws(()=>h.publish(scope,approve(v.record)),/INACTIVE/);
});
test('completed publication persists after restart and historical evidence is not a live file assertion',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open();await computed(h,f.input);
 const p=h.preparePublication(scope,proposal()).record,d=h.publish(scope,approve(p));h.close();
 const b=f.open();assert.deepEqual(b.inspectPublication(scope,p.id),d);assert.equal(b.verifyPublication(scope,p.id,d.record.result),true);
 assert.equal(b.observe(scope,p.id,'OBSERVE_WITHOUT_RETRY').observation,'matching-bytes');
 writeFileSync(join(f.root,'report.json'),'changed');assert.equal(b.observe(scope,p.id,'OBSERVE_WITHOUT_RETRY').observation,'different-bytes');
});
test('pending publication is not revived automatically after process restart',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open();await computed(h,f.input);const p=h.preparePublication(scope,proposal()).record;h.close();
 const b=f.open();assert.throws(()=>b.publish(scope,approve(p)),/FRESH_REVIEW_REQUIRED/);
 assert.equal(b.cancelPublication(scope,p.id).record.state,'cancelled');assert.equal(existsSync(join(f.root,'report.json')),false);
 await computed(b,f.input);const q=b.preparePublication(scope,proposal('new-review')).record;assert.equal(b.publish(scope,approve(q)).record.state,'completed');
});
test('scope mismatch and stale mission cannot authorize publication',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open(),p=h.prepareMission(scope,f.input);
 f.memory.update(f.a.id,f.a.revision,{kind:'knowledge',title:f.a.title,body:'{"type":"integer-series","unit":"items","values":[99]}'});
 const d=await h.executeMission(scope,approveMission(p));assert.equal(d.state,'invalidated');
 assert.throws(()=>h.preparePublication(other,proposal()),/SCOPE/);assert.throws(()=>h.preparePublication(scope,proposal()),/MISSION_REQUIRED/);
 assert.equal(existsSync(join(f.root,'report.json')),false);
});
test('publication never overwrites a destination created after review',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open();await computed(h,f.input);const p=h.preparePublication(scope,proposal()).record;
 writeFileSync(join(f.root,'report.json'),'preserve');const d=h.publish(scope,approve(p));
 // The collision occurs during the ledger's post-claim runtime preparation.
 // Without a verified receipt, the ledger consumes the approval as uncertain.
 assert.equal(d.record.state,'uncertain');assert.equal(d.record.error,'LEDGER_PUBLICATION_UNCERTAIN');
 assert.equal(d.record.result,null);
 assert.equal(readFileSync(join(f.root,'report.json'),'utf8'),'preserve');
 assert.deepEqual(h.observe(scope,p.id,'OBSERVE_WITHOUT_RETRY'),{
  id:p.id,ledgerState:'uncertain',observation:'different-bytes',provesPublication:false,retried:false
 });
 assert.throws(()=>h.publish(scope,approve(p)),/INACTIVE/);
 assert.equal(readFileSync(join(f.root,'report.json'),'utf8'),'preserve');
});
test('rehashed but incorrect computation rejected on durable inspection',{skip:!supported},async t=>{
 const f=fixture(t),h=f.open();await computed(h,f.input);const p=h.preparePublication(scope,proposal()).record;h.close();
 const m=structuredClone(p.manifest),r=JSON.parse(m.content),hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const task=r.missionResult.tasks[0].receipt;task.output.sum=99;task.outputHash=hash(task.output);
 delete r.missionResult.resultHash;r.missionResult.resultHash=hash(r.missionResult);
 m.content=JSON.stringify(r)+'\n';m.bytes=Buffer.byteLength(m.content);m.sha256=createHash('sha256').update(m.content).digest('hex');
 const db=new DatabaseSync(f.path);try{db.prepare('UPDATE artifact_runs SET manifest=?,review_hash=? WHERE id=?').run(JSON.stringify(m),hash(m),p.id);}finally{db.close();}
 assert.throws(()=>f.open().inspectPublication(scope,p.id),/EVIDENCE/);
});
test('default lock and non-report names denied',{skip:!supported},t=>{
 const f=fixture(t),h=f.open();assert.throws(()=>openKnowledgeDeliverables(f.path),/LOCKED/);
 assert.throws(()=>h.preparePublication(scope,proposal('bad','script.sh')),/REQUEST/);
});
