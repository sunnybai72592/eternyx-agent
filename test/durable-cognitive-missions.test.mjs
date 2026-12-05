import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from '../src/cognitive-memory.mjs';
import {openDurableCognitiveMissions,openDurableKnowledgeMissions,verifyDurableCognitiveResult,COGNITIVE_MISSION_RETENTION_CONSENT} from '../src/durable-knowledge-missions.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
const scope={actor:'owner',tenant:'local'},claim={subject:'a',predicate:'state',object:'ready'};
const body=polarity=>JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:[{...claim,polarity}]});
const problem={strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]};
const ref=s=>({id:s.id,revision:s.revision});
const approve=r=>({eventId:r.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'durable-cognitive-')),path=join(dir,'mission.sqlite'),memoryPath=join(dir,'memory.sqlite'),decisionPath=join(dir,'decision.sqlite');
 let time=1000;const clock=()=>time,store=openMemoryStore(memoryPath),mem=store.scope(scope),ledger=openCognitiveMemory(decisionPath,{mode:'offline-review',scope,memoryStore:store,clock}),stores=[];
 const options={mode:'offline-review',scope,memoryStore:store,cognitiveMemory:ledger,clock};
 const reopen=()=>{const q=openDurableCognitiveMissions(path,options);stores.push(q);return q;};
 const evidence=mem.save({kind:'knowledge',title:'Claims',body:body('supports')});
 const numeric=mem.save({kind:'knowledge',title:'Counts',body:'{"type":"integer-series","unit":"items","values":[2,5]}'});
 const d=ledger.execute(approve(ledger.prepare({eventId:'decision',refs:[ref(evidence)],problem,consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT})));
 const input={eventId:'mission',decisionEventId:d.eventId,objective:'Review counts',mappings:[{optionId:'a',goal:'numeric_summary',refs:[ref(numeric)],query:null}],consent:CONTEXT_CONSENT,retentionConsent:COGNITIVE_MISSION_RETENTION_CONSENT};
 t.after(()=>{for(const q of stores)q.close();ledger.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {q:reopen(),reopen,options,path,memoryPath,decisionPath,mem,ledger,evidence,numeric,d,input,advance:n=>time+=n};
}
test('1: independent scope-bound journal and explicit retention consent',t=>{
 const {q,input,path,options}=fixture(t);
 assert.throws(()=>openDurableCognitiveMissions(),/LOCKED/);
 assert.throws(()=>openDurableCognitiveMissions(path,{...options,scope:{actor:'other',tenant:'local'}}),/SCOPE/);
 assert.throws(()=>openDurableKnowledgeMissions(path,options),/FOREIGN_DB/);
 assert.throws(()=>q.prepare({...input,retentionConsent:'yes'}),/RETENTION_CONSENT_REQUIRED/);
 assert.equal(q.list().length,0);
});
test('2: durable exact review and decision lineage across reopen',t=>{
 const {q,input,reopen,d}=fixture(t),p=q.prepare(input);q.close();
 const b=reopen();assert.deepEqual(b.inspect(p.eventId),p);
 assert.equal(p.manifest.mission.decision.resultHash,d.result.resultHash);
 assert.deepEqual(p.manifest.mission.decision.selectedIds,['a']);
 assert.deepEqual(b.prepare(input),p);assert.throws(()=>b.prepare({...input,objective:'changed'}),/EVENT_CONFLICT/);
});
test('3: exact one-use approval and real verified worker execution',async t=>{
 const {q,input,reopen}=fixture(t),p=q.prepare(input);
 await assert.rejects(q.execute({...approve(p),confirmation:'yes'}),/APPROVAL/);
 const d=await q.execute(approve(p));assert.equal(d.state,'completed');
 assert.equal(d.result.missionResult.missionResult.tasks[0].receipt.output.sum,7);
 assert.equal(verifyDurableCognitiveResult(d.manifest,d.result),true);
 q.close();const b=reopen();assert.deepEqual(b.inspect(p.eventId),d);await assert.rejects(b.execute(approve(p)),/INACTIVE/);
});
test('4: cross-connection claim exclusion and live owner recovery denial',async t=>{
 const {q,input,reopen}=fixture(t),p=q.prepare(input),b=reopen(),s=b.prepare({...input,eventId:'second'});
 const running=q.execute(approve(p));assert.equal(b.inspect(p.eventId).state,'running');
 await assert.rejects(b.execute(approve(s)),/BUSY/);
 assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}),/OWNER_LIVE/);
 assert.throws(()=>q.close(),/BUSY/);assert.equal((await running).state,'completed');
 assert.equal((await b.execute(approve(s))).state,'completed');
});
test('5: actual process exit leaves committed claim, explicit interruption never retries',async t=>{
 const {q,input,reopen,path,memoryPath,decisionPath}=fixture(t),p=q.prepare(input);
 const imports=['memory','cognitive-memory','durable-knowledge-missions'].map(s=>JSON.stringify(new URL('../src/'+s+'.mjs',import.meta.url).href));
 const code='import {openMemoryStore} from '+imports[0]+';import {openCognitiveMemory} from '+imports[1]+';import {openDurableCognitiveMissions} from '+imports[2]+';const scope='+JSON.stringify(scope)+',clock=()=>1000,m=openMemoryStore('+JSON.stringify(memoryPath)+'),d=openCognitiveMemory('+JSON.stringify(decisionPath)+',{mode:"offline-review",scope,memoryStore:m,clock}),q=openDurableCognitiveMissions('+JSON.stringify(path)+',{mode:"offline-review",scope,memoryStore:m,cognitiveMemory:d,clock});q.execute('+JSON.stringify(approve(p))+');process.exit(0);';
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000});assert.equal(child.status,0,child.stderr);
 const b=reopen();assert.equal(b.inspect(p.eventId).state,'running');
 assert.throws(()=>b.recover({eventId:p.eventId,confirmation:'yes'}),/RECOVERY_APPROVAL/);
 assert.equal(b.recover({eventId:p.eventId,confirmation:'MARK_DEAD_OWNER_INTERRUPTED'}).state,'interrupted');
 await assert.rejects(b.execute(approve(p)),/INACTIVE/);assert.equal(b.prepare(input).state,'interrupted');
});
test('6: expired review and clock rollback remain denied after restart',async t=>{
 const {q,input,reopen,advance}=fixture(t),p=q.prepare(input);advance(300000);
 await assert.rejects(q.execute(approve(p)),/INACTIVE/);q.close();advance(-1);const b=reopen();
 assert.throws(()=>b.list(),/INVALID_CLOCK/);advance(1);assert.equal(b.inspect(p.eventId).state,'expired');
});
test('7: stale decision and changed task inputs deny persisted dispatch',async t=>{
 const {q,input,reopen,mem,numeric,evidence}=fixture(t),p=q.prepare(input);q.close();
 const next=mem.update(numeric.id,numeric.revision,{kind:'knowledge',title:numeric.title,body:'{"type":"integer-series","unit":"items","values":[9]}'});
 const b=reopen();assert.equal((await b.execute(approve(p))).state,'invalidated');
 const request=structuredClone(input);request.eventId='next';request.mappings[0].refs=[ref(next)];
 const n=b.prepare(request);mem.update(evidence.id,evidence.revision,{kind:'knowledge',title:evidence.title,body:body('opposes')});
 assert.equal((await b.execute(approve(n))).state,'invalidated');
});
test('8: historical verification and live freshness are distinct after decision purge',async t=>{
 const {q,input,ledger,d,reopen}=fixture(t),done=await q.execute(approve(q.prepare(input)));
 assert.equal(q.assess(done.eventId).currentEvidence,'matches_reviewed_inputs');
 ledger.purge({eventId:d.eventId,reviewHash:d.reviewHash,confirmation:'PURGE '+d.reviewHash});
 const b=reopen(),a=b.assess(done.eventId);
 assert.equal(a.currentEvidence,'stale_or_unavailable');assert.equal(a.historicalVerification,'recomputed_against_retained_manifest');
 assert.equal(a.decisionResultHash,d.result.resultHash);assert.equal(a.executionAuthorized,false);
 assert.deepEqual(b.verifyReceipt(done.eventId,done.result),{historical:true,currentEvidence:'stale_or_unavailable',executionAuthorized:false});
});
test('9: pending cancellation preserves durable event tombstone',async t=>{
 const {q,input,reopen}=fixture(t),p=q.prepare(input);assert.equal(q.cancel(p.eventId).state,'cancelled');
 const b=reopen();assert.equal(b.prepare(input).state,'cancelled');await assert.rejects(b.execute(approve(p)),/INACTIVE/);
});
test('10: semantically forged rehashed result fails all historical read paths',async t=>{
 const {q,input,path}=fixture(t),d=await q.execute(approve(q.prepare(input))),fake=structuredClone(d.result);
 fake.missionResult.selectedIds=['forged'];const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');
 assert.equal(verifyDurableCognitiveResult(d.manifest,fake),false);
 const db=new DatabaseSync(path);try{db.prepare('UPDATE mission_runs SET result=?').run(JSON.stringify(fake));}finally{db.close();}
 assert.throws(()=>q.inspect(d.eventId),/RESULT/);assert.throws(()=>q.assess(d.eventId),/RESULT/);assert.throws(()=>q.verifyReceipt(d.eventId,d.result),/RESULT/);
});
