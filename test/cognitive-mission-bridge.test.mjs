import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {openMemoryStore} from '../src/memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from '../src/cognitive-memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {createCognitiveMissionBridge,verifyCognitiveMissionResult} from '../src/cognitive-mission-bridge.mjs';
const scope={actor:'owner',tenant:'local'};
const claim=id=>({subject:id,predicate:'state',object:'ready'});
const body=(polarity='supports')=>JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:['a','b'].map(id=>({...claim(id),polarity}))});
const model=()=>({nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'});
const problem=(budget=2)=>({strategy:{baseline:{budget,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]},{id:'b',cost:1,value:5,required:false,dependsOn:['a']}],conflicts:[]},scenarios:[{id:'stress',budget,overrides:[]}]},gates:['a','b'].map(optionId=>({optionId,claim:claim(optionId),causalModel:model(),minimumEffectBps:5000}))});
const approve=r=>({eventId:r.eventId??r.manifest.eventId,reviewHash:r.reviewHash,confirmation:'APPROVE '+r.reviewHash});
const ref=s=>({id:s.id,revision:s.revision});
function fixture(t,budget=2){
 const dir=mkdtempSync(join(tmpdir(),'cognitive-bridge-')),store=openMemoryStore(join(dir,'memory.sqlite')),mem=store.scope(scope);let time=1000;
 const ledger=openCognitiveMemory(join(dir,'decision.sqlite'),{mode:'offline-review',scope,memoryStore:store,clock:()=>time});
 const bridge=createCognitiveMissionBridge({mode:'offline-review',scope,memoryStore:store,cognitiveMemory:ledger,clock:()=>time});
 t.after(()=>{bridge.close();ledger.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const evidence=mem.save({kind:'knowledge',title:'Claims',body:body()});
 const numeric=mem.save({kind:'knowledge',title:'Counts',body:JSON.stringify({type:'integer-series',unit:'items',values:[2,5]})});
 const text=mem.save({kind:'note',title:'Report',body:'alpha alpha'});
 const d=ledger.execute(approve(ledger.prepare({eventId:'decision',refs:[ref(evidence)],problem:problem(budget),consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT})));
 const mappings=[{optionId:'a',goal:'numeric_summary',refs:[ref(numeric)],query:null},{optionId:'b',goal:'literal_search',refs:[ref(text)],query:'alpha'}].filter(m=>d.result.report.strategy?.best?.selected.includes(m.optionId));
 const request={eventId:'mission',decisionEventId:'decision',objective:'Inspect selected evidence',mappings,consent:CONTEXT_CONSENT};
 return {bridge,ledger,store,mem,evidence,numeric,text,d,request,advance:n=>time+=n};
}
test('reviewed cognitive decision dispatches actual selected dependent worker tasks with separate approval',async t=>{
 const {bridge,d,request}=fixture(t);
 const p=bridge.prepare(request);assert.equal(p.result,null);assert.equal(p.manifest.decision.resultHash,d.result.resultHash);
 assert.deepEqual(p.manifest.mission.graph.tasks.map(x=>[x.id,x.dependsOn]),[['a--summary',[]],['b--source-1',['a--summary']]]);
 await assert.rejects(bridge.execute({...approve(p),confirmation:'yes'}),/APPROVAL_REQUIRED/);
 const done=await bridge.execute(approve(p));assert.equal(done.state,'completed');assert.equal(done.result.missionResult.tasks[0].receipt.output.sum,7);assert.equal(done.result.missionResult.tasks[1].receipt.output.count,2);
 assert.equal(verifyCognitiveMissionResult(done.manifest,done.result),true);assert.equal(done.result.externalActions,false);
 await assert.rejects(bridge.execute(approve(p)),/INACTIVE/);
});
test('only selected options can be mapped and deferred option is never executed',async t=>{
 const {bridge,request,text}=fixture(t,1);
 assert.deepEqual(request.mappings.map(m=>m.optionId),['a']);
 assert.throws(()=>bridge.prepare({...request,mappings:[...request.mappings,{optionId:'b',goal:'text_profile',refs:[ref(text)],query:null}]}),/MAPPING_DENIED/);
 const done=await bridge.execute(approve(bridge.prepare(request)));assert.equal(done.state,'completed');assert.deepEqual(done.result.selectedIds,['a']);assert.equal(done.result.missionResult.tasks.length,1);
});
test('decision source revision invalidates pending execution',async t=>{
 const {bridge,request,mem,evidence}=fixture(t),p=bridge.prepare(request);
 mem.update(evidence.id,evidence.revision,{kind:'knowledge',title:evidence.title,body:body('opposes')});
 const done=await bridge.execute(approve(p));assert.equal(done.state,'invalidated');assert.equal(done.result,null);
 assert.throws(()=>bridge.prepare({...request,eventId:'another'}),/STALE_DECISION/);
});
test('separate task evidence mutation or decision purge invalidates pending authority',async t=>{
 const {bridge,request,mem,numeric,ledger,d}=fixture(t),p=bridge.prepare(request);
 const next=mem.update(numeric.id,numeric.revision,{kind:'knowledge',title:numeric.title,body:JSON.stringify({type:'integer-series',unit:'items',values:[9]})});
 assert.equal((await bridge.execute(approve(p))).state,'invalidated');
 const q=structuredClone(request);q.eventId='next';q.mappings[0].refs=[ref(next)];
 const review=bridge.prepare(q);ledger.purge({eventId:d.eventId,reviewHash:d.reviewHash,confirmation:'PURGE '+d.reviewHash});
 assert.equal((await bridge.execute(approve(review))).state,'invalidated');
});
test('held decisions, wrong scope, missing mapping, bad consent and unknown decision deny',t=>{
 const {bridge,request}=fixture(t,0);
 assert.throws(()=>bridge.prepare({...request,mappings:[{optionId:'a',goal:'text_profile',refs:[],query:null}]}),/DECISION_DENIED/);
 assert.throws(()=>createCognitiveMissionBridge(),/LOCKED/);
 assert.throws(()=>bridge.prepare({...request,consent:'yes'}),/INVALID_REQUEST/);
});
test('scope binding and full selected mapping coverage',t=>{
 const {bridge,request,ledger,store}=fixture(t);
 assert.throws(()=>bridge.prepare({...request,mappings:request.mappings.slice(0,1)}),/MAPPING_DENIED/);
 assert.throws(()=>bridge.prepare({...request,decisionEventId:'missing'}),/UNKNOWN_EVENT/);
 const foreign=createCognitiveMissionBridge({mode:'offline-review',scope:{actor:'other',tenant:'local'},memoryStore:store,cognitiveMemory:ledger});
 try{assert.throws(()=>foreign.prepare(request),/DECISION_DENIED/);}finally{foreign.close();}
});
test('expiry, cancellation and consistent-digest receipt tampering denied',async t=>{
 const {bridge,request,advance}=fixture(t),p=bridge.prepare(request);
 advance(300000);await assert.rejects(bridge.execute(approve(p)),/INACTIVE/);
 const q=bridge.prepare({...request,eventId:'cancel'});bridge.cancel('cancel');await assert.rejects(bridge.execute(approve(q)),/INACTIVE/);
 const r=await bridge.execute(approve(bridge.prepare({...request,eventId:'complete'})));assert.equal(r.state,'completed');
 const fake=structuredClone(r.result);fake.selectedIds=['b'];const {resultHash,...body}=fake;fake.resultHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');assert.equal(verifyCognitiveMissionResult(r.manifest,fake),false);
});
