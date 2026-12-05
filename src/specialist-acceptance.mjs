import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,chmodSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {openMemoryStore} from './memory.mjs';
import {runSpecialistConsole,specialistOperatorScope as scope} from './specialist-console.mjs';
async function localInvoke(args,accept=true){
 const messages=[];
 const r=await runSpecialistConsole(args,{write:s=>messages.push(JSON.parse(s)),ask:async command=>{
  const v=messages.at(-1),verb=command.split(' ')[0],digest=verb==='RETAIN'?v.retentionHash:(v.record?.reviewHash??v.reviewHash);
  assert.equal(command,verb+' '+digest);assert.match(digest,/^[a-f0-9]{64}$/);
  return accept?command:'DECLINE';
 }});
 assert.deepEqual(messages.at(-1),r);return r;
}
// Only caller-owned disposable synthetic fixtures. No account data.
export async function acceptSpecialistLifecycle(root,{invoke=localInvoke}={}){
 const dir=join(root,'specialist-acceptance'),out=join(dir,'out');mkdirSync(dir,{mode:0o700});mkdirSync(out,{mode:0o700});
 const memory=join(dir,'memory.sqlite'),missions=join(dir,'missions.sqlite'),input=join(dir,'request.json'),ledger=join(dir,'ledger.sqlite'),target=join(out,'report.json'),receipt=join(dir,'receipt.json');
 const withMemory=fn=>{const m=openMemoryStore(memory);try{return fn(m.scope(scope));}finally{m.close();}};
 const [a,b]=withMemory(m=>[m.save({kind:'knowledge',title:'Quantities',body:'{"type":"integer-series","unit":"items","values":[3,7]}'}),m.save({kind:'note',title:'Synthetic words',body:'alpha beta'})]);chmodSync(memory,0o600);
 const request={eventId:'first',objective:'Synthetic reviewed portfolio',candidates:[
 {id:'a',goal:'numeric_summary',refs:[{id:a.id,revision:a.revision}],query:null,cost:1,value:5,required:true,dependsOn:[]},
 {id:'b',goal:'text_profile',refs:[{id:b.id,revision:b.revision}],query:null,cost:1,value:3,required:false,dependsOn:['a']}
 ],policy:{budget:2,taskLimit:2,specialistLimits:{quantitative:2,tabular:0,linguistic:2}},conflicts:[],consent:'USE_SELECTED_LOCAL_MEMORY_ONCE'};
 const writeRequest=r=>writeFileSync(input,JSON.stringify(r),{mode:0o600});writeRequest(request);
 const run=(action,args=[],accept=true)=>invoke(['--local-rehearsal',action,memory,missions,...args],accept);
 const checks=[],pass=id=>checks.push(id);
 const preview=await run('preview',[input]);assert.equal(preview.retained,false);assert.equal(existsSync(missions),false);pass('nonretaining-preview');
 assert.equal((await run('prepare',[input],false)).state,'declined');assert.equal(existsSync(missions),false);pass('retention-denial');
 const p=await run('prepare',[input]);assert.equal(p.state,'awaiting_review');assert.equal(statSync(missions).mode&0o077,0);
 assert.equal((await run('execute',['first'],false)).state,'declined');assert.equal((await run('inspect',['first'])).state,'awaiting_review');pass('reviewed-execution-denial');
 const d=await run('execute',['first']);assert.equal(d.state,'completed');assert.equal(d.allocation.value,8);
 const exported=await run('export',['first']);assert.equal(exported.result.missionResult.missionResult.tasks[0].receipt.output.sum,10);
 writeFileSync(receipt,JSON.stringify(exported),{mode:0o600});assert.equal((await invoke(['--local-rehearsal','verify',receipt])).consistent,true);pass('durable-worker-receipt');
 const revised=withMemory(m=>m.update(b.id,b.revision,{kind:'note',title:b.title,body:'alpha beta gamma'}));
 assert.equal((await run('assess',['first'])).currentEvidence,'stale_or_unavailable');
 const second=structuredClone(request);second.eventId='second';second.candidates[1].refs=[{id:revised.id,revision:revised.revision}];second.policy.budget=1;writeRequest(second);
 assert.equal((await run('prepare',[input])).state,'awaiting_review');assert.equal((await run('execute',['second'])).state,'completed');
 const comparison=await run('compare',['first','second']);assert.deepEqual(comparison.removedSelections,['b']);assert.equal(comparison.samePolicy,false);assert.equal(comparison.allocationDelta.tasks,-1);assert.deepEqual(comparison.changedSources,[{id:b.id,revision:revised.revision}]);assert.equal(comparison.improvementEstablished,false);pass('portfolio-evidence-comparison');
 const publishArgs=['first',ledger,out,'first-publication'];
 const declined=await run('publish',publishArgs,false);assert.equal(declined.state,'declined');assert.equal(existsSync(target),false);
 const info=await run('inspect-report',[declined.publicationId,ledger,out]);assert.equal(info.state,'awaiting_review');pass('separate-publication-review');
 assert.equal((await run('cancel-report',[declined.publicationId,ledger,out])).state,'cancelled');
 assert.equal((await run('inspect-report',[declined.publicationId,ledger,out])).state,'cancelled');assert.equal(existsSync(target),false);pass('publication-cancellation');
 const done=await run('publish',['first',ledger,out,'second-publication']);assert.equal(done.state,'completed');
 assert.equal((await run('inspect-report',[done.publicationId,ledger,out])).receiptConsistent,true);
 const report=JSON.parse(readFileSync(target,'utf8'));assert.equal(report.historicalSnapshot,true);assert.equal(report.missionResult.missionResult.allocation.value,8);
 const portable=await invoke(['--local-rehearsal','verify-report',target]);assert.equal(portable.consistent,true);assert.equal(portable.publicationProven,false);pass('historical-report-verification');
 const obs=[done.publicationId,ledger,out];
 assert.equal((await run('observe-report',obs,false)).state,'declined');
 const matching=await run('observe-report',obs);assert.equal(matching.observation.observation,'matching-bytes');assert.equal(matching.observation.retried,false);
 writeFileSync(target,'changed externally');const changed=await run('observe-report',obs);assert.equal(changed.observation.observation,'different-bytes');
 assert.equal((await run('inspect-report',obs)).receiptConsistent,true);pass('current-byte-observation');
 const denied=await run('publish',['second',ledger,out,'second-mission-report'],false);
 assert.equal(denied.state,'declined');assert.equal(readFileSync(target,'utf8'),'changed externally');
 assert.equal((await run('cancel-report',[denied.publicationId,ledger,out])).state,'cancelled');
 assert.equal((await run('status')).counts.completed,2);pass('no-implicit-retry-or-overwrite');
 return {state:'passed',checks,externalActions:false,productionReady:false};
}
