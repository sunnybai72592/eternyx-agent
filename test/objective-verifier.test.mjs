import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createObjectiveVerifier,createToolEvidenceAdjudicator} from '../src/objective-verifier.mjs';
import {createAgentLoop} from '../src/agent-loop.mjs';
import {createAgentAuthorizer} from '../src/agent-authorization.mjs';

const cli=fileURLToPath(new URL('../src/objective-verifier-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};
const call=(id,name,args)=>({id,name,arguments:args});
function scripted(turns){
  const calls=[];
  return {calls,async complete(request){calls.push(request);return turns[Math.min(calls.length-1,turns.length-1)];}};
}
function verifier(overrides={}){
  return createObjectiveVerifier({mode:'offline-rehearsal',scope,adjudicator:createToolEvidenceAdjudicator(),...overrides});
}
const receipt=(sum)=>({taskId:'t1',tool:'math.sum',status:'verified',output:{sum}});

test('the verifier is locked outside offline rehearsal',()=>{
  assert.throws(()=>createObjectiveVerifier(),/VERIFIER_LOCKED/);
  assert.throws(()=>createObjectiveVerifier({mode:'offline-rehearsal',scope,adjudicator:null}),/INVALID_VERIFIER_ADJUDICATOR/);
  assert.throws(()=>createObjectiveVerifier({mode:'offline-rehearsal',scope:null,adjudicator:createToolEvidenceAdjudicator()}),/INVALID_VERIFIER_SCOPE/);
});

test('a criterion met by a verified receipt is a pass',async()=>{
  const v=verifier();
  const result=await v.verify({objective:'add 2, 3 and 5',criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}],receipts:[receipt(10)],final:'ten'});
  assert.equal(result.state,'verified');
  assert.equal(result.objectiveVerified,true);
  assert.equal(result.met,1);
  assert.equal(result.adjudications,1);
  assert.match(result.verificationHash,/^[a-f0-9]{64}$/);
});

test('a receipt that contradicts the criterion is not a pass',async()=>{
  const result=await verifier().verify({objective:'add 2, 3 and 5',criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}],receipts:[receipt(2)],final:'two'});
  assert.equal(result.state,'not_verified');
  assert.equal(result.objectiveVerified,false);
  assert.equal(result.notMet,1);
});

test('absent evidence is insufficient evidence, never a pass',async()=>{
  const noReceipts=await verifier().verify({objective:'add 2, 3 and 5',criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}],receipts:[],final:'ten'});
  assert.equal(noReceipts.state,'insufficient_evidence');
  assert.equal(noReceipts.reason,'NO_VERIFIED_RECEIPTS');
  assert.equal(noReceipts.objectiveVerified,false);
  // An unverified receipt is not evidence at all.
  const unverified=await verifier().verify({objective:'add 2, 3 and 5',criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}],receipts:[{taskId:'t1',tool:'math.sum',status:'failed',output:{sum:10}}],final:'ten'});
  assert.equal(unverified.state,'insufficient_evidence');
  assert.equal(unverified.reason,'NO_VERIFIED_RECEIPTS');
});

test('an unconclusive adjudication never rounds up to a pass',async()=>{
  const result=await verifier().verify({objective:'add 2, 3 and 5',criteria:[{id:'sum',statement:'the answer is correct'}],receipts:[receipt(10)],final:'ten'});
  assert.equal(result.state,'insufficient_evidence');
  assert.equal(result.reason,'ADJUDICATOR_INCONCLUSIVE');
  assert.equal(result.inconclusive,1);
  assert.equal(result.objectiveVerified,false);
});

test('the adjudication budget is checked before any adjudication is spent',async()=>{
  let calls=0;
  const counting={async adjudicate(){calls++;return {verdict:'met',rationale:'x'};}};
  const v=createObjectiveVerifier({mode:'offline-rehearsal',scope,adjudicator:counting,maxAdjudications:2});
  const result=await v.verify({objective:'o',criteria:[{id:'a',statement:'tool:math.sum.sum == 1'},{id:'b',statement:'tool:math.sum.sum == 1'},{id:'c',statement:'tool:math.sum.sum == 1'}],receipts:[receipt(1)],final:'x'});
  assert.equal(result.state,'insufficient_evidence');
  assert.equal(result.reason,'ADJUDICATION_BUDGET_EXHAUSTED');
  assert.equal(result.adjudications,0);
  assert.equal(calls,0);
});

test('malformed criteria and requests are refused',async()=>{
  const v=verifier();
  await assert.rejects(v.verify({objective:'o',criteria:[],receipts:[receipt(1)],final:'x'}),/INVALID_VERIFICATION_CRITERIA/);
  await assert.rejects(v.verify({objective:'o',criteria:[{id:'a',statement:'x'},{id:'a',statement:'y'}],receipts:[receipt(1)],final:'x'}),/INVALID_VERIFICATION_CRITERIA/);
  await assert.rejects(v.verify({objective:'',criteria:[{id:'a',statement:'x'}],receipts:[receipt(1)],final:'x'}),/INVALID_VERIFICATION_OBJECTIVE/);
  await assert.rejects(v.verify({objective:'o',criteria:[{id:'a',statement:'x'}],receipts:[receipt(1)]}),/INVALID_VERIFICATION_REQUEST/);
});

test('the agent loop reports the verdict instead of a hardcoded false',async()=>{
  const transport=scripted([
    {text:null,toolCalls:[call('call_1','math.sum',{values:[2,3,5]})]},
    {text:'The sum is 10.',toolCalls:[]}
  ]);
  const result=await createAgentLoop({transport,authorizer:createAgentAuthorizer(),verifier:verifier(),criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}]}).run('add 2, 3 and 5');
  assert.equal(result.objectiveVerified,true);
  assert.equal(result.verification.state,'verified');
  // The run digest binds the verdict, so two runs cannot share a digest.
  const {runDigest}=await import('../src/agent-loop.mjs');
  const other=await createAgentLoop({transport:scripted([{text:null,toolCalls:[call('call_1','math.sum',{values:[1]})]},{text:'one',toolCalls:[]}]),authorizer:createAgentAuthorizer(),verifier:verifier(),criteria:[{id:'sum',statement:'tool:math.sum.sum == 10'}]}).run('add 1');
  assert.notEqual(runDigest(result),runDigest(other));
});

test('without a verifier the loop never claims the objective was fulfilled',async()=>{
  const transport=scripted([
    {text:null,toolCalls:[call('call_1','math.sum',{values:[2,3,5]})]},
    {text:'The sum is 10.',toolCalls:[]}
  ]);
  const result=await createAgentLoop({transport,authorizer:createAgentAuthorizer()}).run('add 2, 3 and 5');
  assert.equal(result.objectiveVerified,false);
  assert.equal(result.verification,undefined);
});

test('a criteria list without a verifier is refused',()=>{
  assert.throws(()=>createAgentLoop({transport:scripted([]),authorizer:createAgentAuthorizer(),criteria:[{id:'a',statement:'x'}]}),/INVALID_VERIFIER/);
});

test('the operator CLI verifies a recorded run and refuses unknown commands',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-verifier-cli-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runPath=join(dir,'run.json'),criteriaPath=join(dir,'criteria.json');
  writeFileSync(runPath,JSON.stringify({objective:'add 2, 3 and 5',receipts:[receipt(10)],final:'ten'}));
  writeFileSync(criteriaPath,JSON.stringify([{id:'sum',statement:'tool:math.sum.sum == 10'}]));
  const run=args=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,...args],{stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);
    child.stderr.on('data',c=>stderr+=c);
    child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));
  });
  const ok=await run(['verify','--run',runPath,'--criteria',criteriaPath]);
  assert.equal(ok.code,0,ok.stderr);
  const parsed=JSON.parse(ok.stdout.trim());
  assert.equal(parsed.state,'verified');
  assert.equal(parsed.objectiveVerified,true);
  const bad=await run(['approve','--run',runPath]);
  assert.equal(bad.code,1);
  assert.match(bad.stderr,/INVALID_VERIFIER_COMMAND/);
});
