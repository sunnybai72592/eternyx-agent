import test from 'node:test';
import assert from 'node:assert/strict';
import { runHostedModelDrill } from '../src/hosted-model-drill.mjs';

function planReply(){
  return JSON.stringify({
    objective:'Add 12 and 25',
    steps:[
      {id:'a',kind:'tool',title:'Sum',tool:'math.sum',input:{values:[12,25]}},
      {id:'b',kind:'respond',title:'Answer',text:'The total is 37.'}
    ]
  });
}

function adapter({reply=planReply(),cache=null,ok=true}={}){
  return {
    locality:'remote',
    provider:'hosted-candidate',
    model:'openai-fast',
    generate:async()=>{
      if(ok===false) throw Error('HOSTED_PROVIDER_HTTP_ERROR');
      return reply;
    },
    status:()=>({
      lastHttpStatus:ok===false?400:200,
      lastModel:'gpt-6-luna-classic',
      lastErrorDetail:ok===false?'Invalid model or alias':null,
      lastCache:cache??{hit:false,source:null,cacheDate:null}
    })
  };
}

test('the drill runs its offline controls and passes without a live call',async()=>{
  const drill=await runHostedModelDrill({live:false});
  assert.equal(drill.status,'passed');
  assert.equal(drill.live,false);
  assert.equal(drill.controls.rejectedAnswerBecomesNoPlan,true);
  assert.equal(drill.controls.unknownToolStepDropped,true);
  assert.equal(drill.controls.acceptedPlanIsValidated,true);
  assert.equal(drill.controls.acceptedPlanHasDigest,true);
  assert.equal(drill.credential.source,'provider-anonymous-tier');
  assert.equal(drill.credential.held,false);
  assert.match(drill.whatThisDoesNotClose,/What this does not close/);
});

test('a live call that was served from a cache is not reported as a fresh hosted inference',async()=>{
  const drill=await runHostedModelDrill({
    live:true,
    adapter:adapter({cache:{hit:true,source:'x-cache:HIT',cacheDate:'2026-12-13T00:42:29.694Z'}})
  });
  assert.equal(drill.status,'failed');
  assert.equal(drill.call.cached,true);
  assert.equal(drill.call.ok,false);
  assert.equal(drill.call.error,'HOSTED_PROVIDER_CACHED_RESPONSE');
  assert.equal(drill.call.cacheEvidence.source,'x-cache:HIT');
  assert.equal(drill.call.plan.steps.length>0,true);
});

test('a fresh live call is reported as one, with the plan and its digest',async()=>{
  const drill=await runHostedModelDrill({live:true,adapter:adapter()});
  assert.equal(drill.status,'passed');
  assert.equal(drill.call.cached,false);
  assert.equal(drill.call.ok,true);
  assert.ok(drill.call.plan.steps.length>0);
  assert.match(drill.call.digest,/^[0-9a-f]{64}$/);
});

test('a provider refusal is reported as a failure, not as a plan',async()=>{
  const drill=await runHostedModelDrill({live:true,adapter:adapter({ok:false})});
  assert.equal(drill.status,'failed');
  assert.equal(drill.call.ok,false);
  assert.equal(drill.call.error,'HOSTED_PROVIDER_HTTP_ERROR');
  assert.equal(drill.call.httpStatus,400);
  assert.match(drill.call.providerError,/Invalid model or alias/);
  assert.equal(drill.call.plan,null);
});
