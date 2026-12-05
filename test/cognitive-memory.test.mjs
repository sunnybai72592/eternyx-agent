import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from '../src/cognitive-memory.mjs';
const scope={actor:'owner',tenant:'local'},claim={subject:'a',predicate:'state',object:'ready'};
const problem=()=>({strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]});
const body=polarity=>JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:[{...claim,polarity}]});
const req=(s,eventId='one')=>({eventId,refs:[{id:s.id,revision:s.revision}],problem:problem(),consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const purge=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'PURGE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'cognitive-memory-')),path=join(dir,'cognitive.sqlite'),store=openMemoryStore(join(dir,'memory.sqlite')),memory=store.scope(scope),stores=[];let time=1000;
 const opts={mode:'offline-review',scope,memoryStore:store,clock:()=>time};
 const reopen=()=>{const r=openCognitiveMemory(path,opts);stores.push(r);return r;};
 t.after(()=>{for(const r of stores)r.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const source=memory.save({kind:'knowledge',title:'Evidence',body:body('supports')});
 return {path,store,memory,source,opts,r:reopen(),reopen,advance:n=>time+=n};
}
test('retains exact pending and completed decision across restart',t=>{
 const {r,reopen,source}=fixture(t),p=r.prepare(req(source));r.close();
 const s=reopen();assert.equal(s.inspect('one').state,'awaiting_review');
 const done=s.execute(approve(p));assert.equal(done.result.report.state,'candidate_for_manual_review');
 assert.deepEqual(done.result.report.strategy.best.selected,['a']);s.close();
 const q=reopen();assert.deepEqual(q.verifyReceipt('one',done.result),{historical:true,currentEvidence:'matches_reviewed_snapshot'});
 assert.equal(q.list()[0].decision,'candidate_for_manual_review');assert.throws(()=>q.execute(approve(p)),/INACTIVE/);
});
test('cross-connection one-use review and event conflict',t=>{
 const {r,reopen,source}=fixture(t),s=reopen(),p=r.prepare(req(source));
 assert.deepEqual(s.prepare(req(source)),p);
 const changed=req(source);changed.problem.gates[0].minimumEffectBps=6000;
 assert.throws(()=>s.prepare(changed),/EVENT_CONFLICT/);assert.throws(()=>s.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 s.execute(approve(p));assert.throws(()=>r.execute(approve(p)),/INACTIVE/);
});
test('historical verification survives changed or deleted memory without claiming freshness',t=>{
 const {r,source,memory,reopen}=fixture(t),done=r.execute(approve(r.prepare(req(source))));
 const next=memory.update(source.id,source.revision,{kind:'knowledge',title:source.title,body:body('opposes')});
 const q=reopen();assert.deepEqual(q.verifyReceipt('one',done.result),{historical:true,currentEvidence:'stale_or_unavailable'});
 const revised=q.execute(approve(q.prepare(req(next,'two'))));
 assert.equal(revised.result.report.state,'hold_no_eligible_options');
 memory.remove(next.id,next.revision);assert.equal(q.verifyReceipt('two',revised.result).historical,true);
 assert.equal(q.inspect('two').currentEvidence,'stale_or_unavailable');
});
test('pending source change denies execution durably and cannot be replayed',t=>{
 const {r,source,memory,reopen}=fixture(t),p=r.prepare(req(source));memory.remove(source.id,source.revision);
 assert.throws(()=>r.execute(approve(p)),/STALE/);assert.equal(reopen().inspect('one').state,'invalidated');
 assert.throws(()=>reopen().execute(approve(p)),/INACTIVE/);
});
test('retention consent, scope, foreign database and expiry fail closed',t=>{
 const {r,path,source,opts,store,advance,reopen}=fixture(t);
 assert.throws(()=>openCognitiveMemory(path,{scope,memoryStore:store}),/LOCKED/);
 assert.throws(()=>openCognitiveMemory(path,{...opts,scope:{actor:'other',tenant:'local'}}),/SCOPE_DENIED/);
 assert.throws(()=>r.prepare({...req(source),retentionConsent:'yes'}),/RETENTION_CONSENT_REQUIRED/);
 assert.throws(()=>r.prepare({...req(source),consent:'yes'}),/MEMORY_CONSENT_REQUIRED/);
 const p=r.prepare(req(source));advance(300000);assert.throws(()=>r.execute(approve(p)),/INACTIVE/);
 advance(-1);assert.throws(()=>reopen().inspect('one'),/INVALID_CLOCK/);advance(1);
 assert.equal(reopen().inspect('one').state,'expired');
 const foreign=path+'.other',db=new DatabaseSync(foreign);db.exec("CREATE TABLE keep(v TEXT); INSERT INTO keep VALUES('safe');");db.close();
 assert.throws(()=>openCognitiveMemory(foreign,opts),/FOREIGN_DB/);
});
test('semantic tamper with recomputed receipt hash fails historical verification',t=>{
 const {r,path,source}=fixture(t),done=r.execute(approve(r.prepare(req(source))));
 const {resultHash,...fake}=structuredClone(done.result);fake.report.state='executed';
 const db=new DatabaseSync(path);try{db.prepare('UPDATE cognitive_reviews SET result=? WHERE event_id=?').run(JSON.stringify({...fake,resultHash:createHash('sha256').update(JSON.stringify(fake)).digest('hex')}),'one');}finally{db.close();}
 assert.throws(()=>r.inspect('one'),/INTEGRITY/);assert.throws(()=>r.verifyReceipt('one',done.result),/INTEGRITY/);
});
test('explicit purge clears retained evidence and preserves replay tombstone',t=>{
 const {r,source,path,reopen}=fixture(t),done=r.execute(approve(r.prepare(req(source))));
 assert.throws(()=>r.purge({...purge(done),confirmation:'yes'}),/PURGE_REQUIRED/);
 const p=r.purge(purge(done));assert.equal(p.state,'purged');assert.equal(p.manifest,null);assert.equal(p.result,null);
 const db=new DatabaseSync(path);try{const row=db.prepare('SELECT manifest,snapshot,result FROM cognitive_reviews WHERE event_id=?').get('one');assert.equal(row.manifest,null);assert.equal(row.snapshot,null);assert.equal(row.result,null);}finally{db.close();}
 const q=reopen();assert.equal(q.inspect('one').currentEvidence,'purged');assert.throws(()=>q.prepare(req(source)),/EVENT_PURGED/);
 assert.deepEqual(q.verifyReceipt('one',done.result),{historical:false,currentEvidence:'purged'});
 const pending=q.prepare(req(source,'two'));q.cancel('two');assert.throws(()=>q.execute(approve(pending)),/INACTIVE/);
});
