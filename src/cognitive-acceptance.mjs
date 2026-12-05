import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {openMemoryStore} from './memory.mjs';
import {runCognitiveConsole} from './cognitive-console.mjs';
const scope={actor:'local-operator',tenant:'local'};
const claim={subject:'a',predicate:'state',object:'ready'};
const sourceBody=polarity=>JSON.stringify({type:'signed-claims-v1',origin:'synthetic-inspection',claims:[{...claim,polarity}]});
const problem=()=>({strategy:{baseline:{budget:1,options:[{id:'a',cost:1,value:3,required:false,dependsOn:[]}],conflicts:[]},scenarios:[{id:'stress',budget:1,overrides:[]}]},gates:[{optionId:'a',claim,minimumEffectBps:5000,causalModel:{nodes:[{id:'X',kind:'root',probabilityTrueBps:0},{id:'Y',kind:'mechanism',parents:['X'],table:[false,true]}],evidence:[{id:'X',value:false}],interventions:[{id:'X',value:true}],target:'Y'}}]});
async function localDriver(args,accept){
 const messages=[];
 const result=await runCognitiveConsole(args,{write:line=>messages.push(JSON.parse(line)),ask:async prompt=>{
  const v=messages.at(-1),verb=prompt.split(' ')[1],digest=verb==='RETAIN'?v.retentionHash:v.review.reviewHash;
  assert.equal(prompt,'Type '+verb+' '+digest);assert.match(digest,/^[a-f0-9]{64}$/);
  return accept?verb+' '+digest:'DECLINE';
 }});
 assert.deepEqual(messages.at(-1),result);return result;
}
// Caller creates an empty private disposable root. No live accounts or data.
export async function acceptCognitiveLifecycle(root,{invoke=localDriver}={}){
 const dir=join(root,'cognitive-acceptance');mkdirSync(dir,{mode:0o700});
 const memory=join(dir,'memory.sqlite'),ledger=join(dir,'ledger.sqlite'),file=join(dir,'request.json');
 const run=(command,args=[],accept=true)=>invoke([command,memory,ledger,...args],accept);
 let source;
 const writeRequest=(eventId,s)=>writeFileSync(file,JSON.stringify({eventId,refs:[{id:s.id,revision:s.revision}],problem:problem()}),{mode:0o600});
 const withMemory=fn=>{const store=openMemoryStore(memory);try{return fn(store.scope(scope));}finally{store.close();}};
 source=withMemory(m=>m.save({kind:'knowledge',title:'Synthetic evidence',body:sourceBody('supports')}));
 writeRequest('first',source);
 const declined=await run('prepare',[file],false);
 assert.equal(declined.state,'cancelled');assert.equal(declined.retained,false);assert.equal(existsSync(ledger),false);
 const p=await run('prepare',[file]);assert.equal(p.state,'awaiting_review');assert.equal(p.result,null);
 const denied=await run('approve',['first'],false);assert.equal(denied.state,'declined');
 assert.equal((await run('inspect',['first'])).state,'awaiting_review');
 const done=await run('approve',['first']);assert.equal(done.state,'completed');
 assert.deepEqual(done.result.report.strategy.best.selected,['a']);assert.equal(done.result.report.executed,false);
 const first=await run('inspect',['first']);assert.equal(first.historicalVerification,'recomputed_from_retained_snapshot');
 assert.equal(first.currentEvidence,'matches_reviewed_snapshot');assert.deepEqual(first.result,done.result);
 const revised=withMemory(m=>m.update(source.id,source.revision,{kind:'knowledge',title:source.title,body:sourceBody('opposes')}));
 writeRequest('second',revised);
 assert.equal((await run('prepare',[file])).state,'awaiting_review');
 const second=await run('approve',['second']);assert.equal(second.result.report.state,'hold_no_eligible_options');
 const comparison=await run('compare',['first','second']);
 assert.equal(comparison.sameReviewedProblem,true);assert.deepEqual(comparison.removedSelections,['a']);
 assert.equal(comparison.baseline.currentEvidence,'stale_or_unavailable');
 assert.equal(comparison.candidate.currentEvidence,'matches_reviewed_snapshot');
 assert.equal(comparison.executionAuthorized,false);assert.equal(comparison.improvementEstablished,false);
 assert.deepEqual(comparison.changedSources,[{id:revised.id,revision:revised.revision}]);
 const refused=await run('purge',['first'],false);assert.equal(refused.state,'declined');
 assert.equal((await run('inspect',['first'])).state,'completed');
 assert.equal((await run('purge',['first'])).state,'purged');
 const purged=await run('inspect',['first']);assert.equal(purged.manifest,null);assert.equal(purged.result,null);
 assert.equal(purged.currentEvidence,'purged');
 const history=await run('list');assert.equal(history.records.length,2);
 assert.equal(history.records.find(r=>r.eventId==='second').state,'completed');
 return {state:'passed',retentionDeniedWithoutLedger:true,approvalDeniedWithoutResult:true,reopenedReceiptVerified:true,changedEvidenceDetected:true,purgeConfirmed:true,externalActions:false};
}
