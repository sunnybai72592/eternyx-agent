import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {openMemoryStore} from '../src/memory.mjs';
import {runCognitiveConsole,safeCognitiveJSON} from '../src/cognitive-console.mjs';
const scope={actor:'local-operator',tenant:'local'},claim={subject:'a',predicate:'state',object:'ready'};
const problem={strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]};
const body=polarity=>JSON.stringify({type:'signed-claims-v1',origin:'inspection',claims:[{...claim,polarity}]});
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'cognitive-console-')),memory=join(dir,'memory.sqlite'),ledger=join(dir,'ledger.sqlite'),file=join(dir,'request.json');
 const store=openMemoryStore(memory),mem=store.scope(scope);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const source=mem.save({kind:'knowledge',title:'Evidence',body:body('supports')});
 const request=(s=source,eventId='one',p=problem)=>writeFileSync(file,JSON.stringify({eventId,refs:[{id:s.id,revision:s.revision}],problem:p}));
 request();
 const run=(command,arg,other,ask=async prompt=>prompt.slice(5))=>runCognitiveConsole([command,memory,ledger,...(arg?[arg]:[]),...(other?[other]:[])],{write:()=>{},ask});
 return {memory,ledger,file,mem,source,request,run};
}
test('retention and execution are distinct approvals across separate console invocations',async t=>{
 const {run,file,ledger}=fixture(t);
 const denied=await run('prepare',file,null,async()=>null);assert.equal(denied.retained,false);assert.equal(existsSync(ledger),false);
 const p=await run('prepare',file);assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);
 const d=await run('approve','one',null,async()=> 'wrong');assert.equal(d.state,'declined');
 const done=await run('approve','one');assert.equal(done.state,'completed');assert.deepEqual(done.result.report.strategy.best.selected,['a']);
 const inspect=await run('inspect','one');assert.equal(inspect.historicalVerification,'recomputed_from_retained_snapshot');
 await assert.rejects(run('approve','one'),/INACTIVE/);
 assert.equal((await run('list')).records.length,1);
});
test('changed evidence requires fresh review and historical comparison explains a changed recommendation',async t=>{
 const {run,file,mem,source,request}=fixture(t);await run('prepare',file);await run('approve','one');
 const next=mem.update(source.id,source.revision,{kind:'knowledge',title:source.title,body:body('opposes')});request(next,'two');
 await run('prepare',file);await run('approve','two');
 const result=await run('compare','one','two');assert.equal(result.sameReviewedProblem,true);
 assert.deepEqual(result.removedSelections,['a']);assert.equal(result.candidate.state,'hold_no_eligible_options');
 assert.equal(result.baseline.currentEvidence,'stale_or_unavailable');assert.equal(result.improvementEstablished,false);assert.equal(result.executionAuthorized,false);
 assert.deepEqual(result.changedSources,[{id:next.id,revision:next.revision}]);
 await run('purge','one');await assert.rejects(run('compare','one','two'),/COMPLETED_REQUIRED/);
});
test('source mutation during retention confirmation fails without creating ledger',async t=>{
 const {run,file,mem,source,ledger}=fixture(t);
 await assert.rejects(run('prepare',file,null,async prompt=>{mem.remove(source.id,source.revision);return prompt.slice(5);}),/CONTEXT_STALE/);
 assert.equal(existsSync(ledger),false);
});
test('read commands do not create missing ledger and piped mutation is refused by actual CLI',async t=>{
 const {run,file,memory,ledger}=fixture(t);
 await assert.rejects(run('list'),/ENOENT/);assert.equal(existsSync(ledger),false);
 const cli=new URL('../src/cognitive-cli.mjs',import.meta.url);
 const r=spawnSync(process.execPath,[decodeURIComponent(cli.pathname),'prepare',memory,ledger,file],{input:'RETAIN anything\n',encoding:'utf8',timeout:5000});
 assert.equal(r.status,1);assert.match(r.stderr,/INTERACTIVE_REQUIRED/);assert.equal(existsSync(ledger),false);
});
test('terminal output escapes bidirectional and control characters',()=>{
 const s=safeCognitiveJSON({title:'a\u202eb\u001b\u0085'});assert.equal(s.includes('\u202e'),false);assert.equal(s.includes('\u0085'),false);assert.equal(JSON.parse(s).title,'a\u202eb\u001b\u0085');
});
