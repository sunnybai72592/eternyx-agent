import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openMemoryStore} from '../src/memory.mjs';
import {openCognitiveMemory,RETENTION_CONSENT} from '../src/cognitive-memory.mjs';
import {CONTEXT_CONSENT} from '../src/contextual-memory.mjs';
import {runMissionOperator,verifyMissionPackage} from '../src/cognitive-mission-operator.mjs';
import {createHash} from 'node:crypto';
const scope={actor:'local-operator',tenant:'local'},claim={subject:'a',predicate:'state',object:'ready'};
const problem={strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]};
const ref=s=>({id:s.id,revision:s.revision});
const num=values=>JSON.stringify({type:'integer-series',unit:'items',values});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'cognitive-mission-operator-')),m=join(dir,'memory.sqlite'),d=join(dir,'decision.sqlite'),q=join(dir,'mission.sqlite'),file=join(dir,'request.json');
 const store=openMemoryStore(m),mem=store.scope(scope),ledger=openCognitiveMemory(d,{mode:'offline-review',scope,memoryStore:store});
 const s=mem.save({kind:'knowledge',title:'Claims',body:JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:[{...claim,polarity:'supports'}]})});
 const n=mem.save({kind:'knowledge',title:'Counts',body:num([2,5])});
 const p=ledger.prepare({eventId:'decision',refs:[ref(s)],problem,consent:CONTEXT_CONSENT,retentionConsent:RETENTION_CONSENT});
 const decision=ledger.execute({eventId:p.eventId,reviewHash:p.reviewHash,confirmation:'APPROVE '+p.reviewHash});
 const input={eventId:'mission',decisionEventId:decision.eventId,objective:'Review counts',mappings:[{optionId:'a',goal:'numeric_summary',refs:[ref(n)],query:null}]};
 writeFileSync(file,JSON.stringify(input));ledger.close();
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const args=(command,arg)=>[command,m,d,q,...(arg?[arg]:[])];
 const run=(command,arg,ask=async prompt=>prompt.slice(5))=>runMissionOperator(args(command,arg),{write:()=>{},ask});
 return {m,d,q,file,dir,mem,n,s,input,run,args};
}
test('decision discovery is minimized, declined retention does not create ledger, exact preview persists',async t=>{
 const {run,file,q}=fixture(t);
 const decisions=await run('decisions');assert.deepEqual(decisions.records,[{eventId:'decision',decision:'candidate_for_manual_review',selected:['a'],currentEvidence:'matches_reviewed_snapshot',eligibleForMission:true}]);assert.equal(existsSync(q),false);
 assert.equal((await run('prepare',file,async()=>null)).retained,false);assert.equal(existsSync(q),false);
 const p=await run('prepare',file);assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);
 const list=await run('list','awaiting_review');assert.equal(list.records.length,1);assert.equal(Object.hasOwn(list.records[0],'manifest'),false);assert.equal((await run('status')).remaining,15);
});
test('exact separate approval runs workers and durable history remains verifiable',async t=>{
 const {run,file}=fixture(t);const p=await run('prepare',file);
 assert.equal((await run('approve','mission',async()=> 'wrong')).state,'declined');
 const done=await run('approve','mission');assert.equal(done.state,'completed');assert.equal(done.result.missionResult.missionResult.tasks[0].receipt.output.sum,7);
 assert.deepEqual(await run('inspect','mission'),done);assert.equal((await run('assess','mission')).currentEvidence,'matches_reviewed_inputs');
 await assert.rejects(run('approve','mission'),/INACTIVE/);assert.equal(p.reviewHash,done.reviewHash);
});
test('retention binds compiled inputs and denies stale source during prompt without adding a mission',async t=>{
 const {run,file,mem,n}=fixture(t);
 await assert.rejects(run('prepare',file,async prompt=>{mem.update(n.id,n.revision,{kind:'knowledge',title:n.title,body:num([9])});return prompt.slice(5);}),/CONTEXT_STALE/);
 assert.equal((await run('list')).records.length,0);
});
test('pending cancellation is exact and status filters distinguish terminal events',async t=>{
 const {run,file}=fixture(t);await run('prepare',file);
 assert.equal((await run('cancel','mission',async()=>null)).state,'declined');
 assert.equal((await run('cancel','mission')).state,'cancelled');assert.equal((await run('list','completed')).records.length,0);assert.equal((await run('status')).counts.cancelled,1);
 await assert.rejects(run('approve','mission'),/INACTIVE/);
});
test('export requires exact digest and offline verification binds independently retained reference',async t=>{
 const {run,file,dir}=fixture(t);const p=await run('prepare',file);await run('approve','mission');
 assert.equal((await run('export','mission',async()=>null)).state,'declined');
 const packet=await run('export','mission');assert.equal(verifyMissionPackage(packet,'mission',p.reviewHash),true);assert.equal(verifyMissionPackage(packet,'mission','0'.repeat(64)),false);
 const path=join(dir,'receipt.json');writeFileSync(path,JSON.stringify(packet));
 const checked=await runMissionOperator(['verify',path,'mission',p.reviewHash],{write:()=>{}});assert.equal(checked.verified,true);assert.equal(checked.currentEvidence,'not_checked');
 const fake=structuredClone(packet);fake.result.missionResult.selectedIds=['b'];const {packageHash,...body}=fake;fake.packageHash=createHash('sha256').update(JSON.stringify(body)).digest('hex');assert.equal(verifyMissionPackage(fake,'mission',p.reviewHash),false);
});
test('current evidence assessment changes independently of historical output',async t=>{
 const {run,file,mem,n}=fixture(t);await run('prepare',file);await run('approve','mission');
 mem.remove(n.id,n.revision);const r=await run('assess','mission');assert.equal(r.currentEvidence,'stale_or_unavailable');assert.equal(r.historicalVerification,'recomputed_against_retained_manifest');
});
test('actual CLI rejects piped mutation, existing ledgers required for inspection and distinct files',async t=>{
 const {run,args,m,d,file,q}=fixture(t);
 await assert.rejects(run('list'),/ENOENT/);assert.equal(existsSync(q),false);
 await assert.rejects(runMissionOperator(['prepare',m,d,m,file],{write:()=>{},ask:async()=>''}),/DISTINCT_DATABASES/);
 const cli=fileURLToPath(new URL('../src/cognitive-mission-operator-cli.mjs',import.meta.url)),r=spawnSync(process.execPath,[cli,...args('prepare',file)],{input:'RETAIN anything\n',encoding:'utf8',timeout:10000});assert.equal(r.status,1);assert.match(r.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(q),false);
});
