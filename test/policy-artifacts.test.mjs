import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {openPolicyArtifacts,effectiveRetryPolicy,POLICY_KINDS} from '../src/policy-artifacts.mjs';

const cli=fileURLToPath(new URL('../src/policy-artifacts-cli.mjs',import.meta.url));
const scope={actor:'operator',tenant:'local'};
const sha='a'.repeat(64);

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'eternyx-policy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function store(t,overrides={}){
  const dir=fixture(t);
  const s=openPolicyArtifacts(join(dir,'policy.sqlite'),{mode:'offline-review',scope,...overrides});
  t.after(()=>s.close());
  return s;
}
const hypothesisMetrics={paired:10,candidateWins:8,candidateLosses:2,baselineError:100,candidateError:40};

test('the registry is locked outside offline review',()=>{
  assert.throws(()=>openPolicyArtifacts('/tmp/x.sqlite',{mode:'locked',scope}),/POLICY_LOCKED/);
  assert.throws(()=>openPolicyArtifacts('/tmp/x.sqlite',{mode:'offline-review',scope:null}),/INVALID_POLICY_SCOPE/);
  assert.throws(()=>openPolicyArtifacts('relative.sqlite',{mode:'offline-review',scope}),/INVALID_POLICY_CONFIG/);
});

test('a candidate that fails its gate can never be activated',t=>{
  const s=store(t);
  const losing=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:{...hypothesisMetrics,candidateWins:1,candidateLosses:9}}});
  assert.equal(losing.gatePassed,false);
  assert.equal(losing.gate,'hypothesis-gate');
  // The system refuses the activation even with a correct review hash.
  assert.throws(()=>s.activate({id:losing.id,reviewHash:losing.reviewHash,confirmation:'APPROVE '+losing.reviewHash}),/POLICY_GATE_REFUSED/);
  assert.equal(s.active('hypothesis.rule'),null);
  // The refusal itself is recorded in the chain.
  assert.ok(s.events(50).some(e=>e.event==='activation_refused'));
});

test('too little paired evidence is refused by the gate',t=>{
  const s=store(t);
  const thin=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:{...hypothesisMetrics,paired:2}}});
  assert.equal(thin.gatePassed,false);
  assert.equal(thin.gateReason,'INSUFFICIENT_PAIRED_EVIDENCE');
});

test('the gate reason codes are pinned, and the docs spell them the same way',t=>{
  const s=store(t);
  const notLower=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:{...hypothesisMetrics,candidateError:100}}});
  assert.equal(notLower.gatePassed,false);
  assert.equal(notLower.gateReason,'CANDIDATE_ERROR_NOT_LOWER');
  const noWin=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:{...hypothesisMetrics,candidateWins:2,candidateLosses:2}}});
  assert.equal(noWin.gatePassed,false);
  assert.equal(noWin.gateReason,'CANDIDATE_DID_NOT_IMPROVE');
  // The documented reason codes are the same strings the gate returns.
  const doc=readFileSync(fileURLToPath(new URL('../docs/governed-policy-artifacts.md',import.meta.url)),'utf8');
  assert.match(doc,/CANDIDATE_ERROR_NOT_LOWER/);
  assert.match(doc,/CANDIDATE_DID_NOT_IMPROVE/);
});

test('a reviewed candidate is activated and supersedes the previous version',t=>{
  const s=store(t);
  const first=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  assert.equal(first.gatePassed,true);
  const activated=s.activate({id:first.id,reviewHash:first.reviewHash,confirmation:'APPROVE '+first.reviewHash});
  assert.equal(activated.state,'active');
  assert.equal(activated.version,1);
  assert.equal(s.active('hypothesis.rule').version,1);
  // A second candidate becomes version 2 and supersedes version 1.
  const second=s.propose({kind:'hypothesis.rule',payload:{rule:'median3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  assert.equal(second.version,2);
  s.activate({id:second.id,reviewHash:second.reviewHash,confirmation:'APPROVE '+second.reviewHash});
  assert.equal(s.active('hypothesis.rule').version,2);
  const states=s.list().map(v=>[v.version,v.state]);
  assert.deepEqual(states,[[1,'superseded'],[2,'active']]);
});

test('activation requires the exact typed confirmation',t=>{
  const s=store(t);
  const c=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  assert.throws(()=>s.activate({id:c.id,reviewHash:c.reviewHash,confirmation:'APPROVE'}),/POLICY_APPROVAL_REQUIRED/);
  assert.throws(()=>s.activate({id:c.id,reviewHash:'b'.repeat(64),confirmation:'APPROVE '+'b'.repeat(64)}),/POLICY_APPROVAL_REQUIRED/);
  assert.throws(()=>s.activate({id:c.id,reviewHash:c.reviewHash,confirmation:'APPROVE '+c.reviewHash+'x'}),/POLICY_APPROVAL_REQUIRED/);
  assert.throws(()=>s.activate({id:c.id,reviewHash:c.reviewHash,confirmation:'approve '+c.reviewHash}),/POLICY_APPROVAL_REQUIRED/);
  assert.equal(s.active('hypothesis.rule'),null);
});

test('a retry policy may narrow the retryable set but never widen it',t=>{
  const s=store(t);
  const widened=s.propose({kind:'retry.policy',payload:{maxAttempts:3,baseDelayMs:1000,maxDelayMs:30000,jitter:0.2,retryableCodes:['WORKER_CRASHED','POLICY_DENIED']},evidence:{source:'scheduler',sourceHash:sha,metrics:{attempts:5}}});
  assert.equal(widened.gatePassed,false);
  assert.equal(widened.gateReason,'RETRYABLE_SET_WIDENED');
  const narrowed=s.propose({kind:'retry.policy',payload:{maxAttempts:2,baseDelayMs:1000,maxDelayMs:30000,jitter:0.2,retryableCodes:['WORKER_CRASHED']},evidence:{source:'scheduler',sourceHash:sha,metrics:{attempts:5}}});
  assert.equal(narrowed.gatePassed,true);
  s.activate({id:narrowed.id,reviewHash:narrowed.reviewHash,confirmation:'APPROVE '+narrowed.reviewHash});
  const effective=effectiveRetryPolicy(s);
  assert.equal(effective.source,'policy-artifact');
  assert.deepEqual([...effective.retryableCodes],['WORKER_CRASHED']);
  assert.equal(effective.maxAttempts,2);
});

test('without an artifact the effective retry policy is the default',t=>{
  const s=store(t);
  const effective=effectiveRetryPolicy(s);
  assert.equal(effective.source,undefined);
  assert.equal(effective.maxAttempts,3);
});

test('an earlier version can be rolled back and the rollback is recorded',t=>{
  const s=store(t);
  const first=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  s.activate({id:first.id,reviewHash:first.reviewHash,confirmation:'APPROVE '+first.reviewHash});
  const second=s.propose({kind:'hypothesis.rule',payload:{rule:'median3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  s.activate({id:second.id,reviewHash:second.reviewHash,confirmation:'APPROVE '+second.reviewHash});
  assert.equal(s.active('hypothesis.rule').version,2);
  // The rollback needs its own exact typed confirmation.
  assert.throws(()=>s.rollback({kind:'hypothesis.rule',version:1,reviewHash:first.reviewHash,confirmation:'APPROVE '+first.reviewHash}),/POLICY_APPROVAL_REQUIRED/);
  const rolled=s.rollback({kind:'hypothesis.rule',version:1,reviewHash:first.reviewHash,confirmation:'ROLLBACK '+first.reviewHash});
  assert.equal(rolled.state,'active');
  assert.equal(s.active('hypothesis.rule').version,1);
  assert.ok(s.events(50).some(e=>e.event==='rolled_back'));
});

test('the event chain is hash chained and verifies',t=>{
  const s=store(t);
  const c=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  s.activate({id:c.id,reviewHash:c.reviewHash,confirmation:'APPROVE '+c.reviewHash});
  const state=s.verify();
  assert.equal(state.valid,true);
  assert.ok(state.entries>=2);
});

test('a foreign database and a foreign scope are refused',t=>{
  const dir=fixture(t);
  const path=join(dir,'policy.sqlite');
  const first=openPolicyArtifacts(path,{mode:'offline-review',scope});
  first.close();
  assert.throws(()=>openPolicyArtifacts(path,{mode:'offline-review',scope:{actor:'other',tenant:'local'}}),/POLICY_SCOPE_DENIED/);
});

test('an unknown policy kind is refused',t=>{
  const s=store(t);
  assert.throws(()=>s.propose({kind:'anything.goes',payload:{},evidence:{source:'x',sourceHash:sha,metrics:hypothesisMetrics}}),/INVALID_POLICY_KIND/);
  assert.deepEqual([...POLICY_KINDS],['hypothesis.rule','retry.policy']);
});

test('the operator CLI reports the registry and refuses unknown commands',async t=>{
  const dir=fixture(t);
  const path=join(dir,'policy.sqlite');
  const s=openPolicyArtifacts(path,{mode:'offline-review',scope:{actor:'local-operator',tenant:'local'}});
  const c=s.propose({kind:'hypothesis.rule',payload:{rule:'mean3'},evidence:{source:'learning-history',sourceHash:sha,metrics:hypothesisMetrics}});
  s.activate({id:c.id,reviewHash:c.reviewHash,confirmation:'APPROVE '+c.reviewHash});
  s.close();
  const env={...process.env,ETERNYX_POLICY_ARTIFACTS_PATH:path};
  const run=args=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);
    child.stderr.on('data',c=>stderr+=c);
    child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));
  });
  const list=await run(['list']);
  assert.equal(list.code,0,list.stderr);
  assert.equal(JSON.parse(list.stdout.trim()).length,1);
  const active=await run(['active','hypothesis.rule']);
  assert.equal(JSON.parse(active.stdout.trim()).version,1);
  const verify=await run(['verify']);
  assert.equal(JSON.parse(verify.stdout.trim()).valid,true);
  const policy=await run(['retry-policy']);
  assert.equal(JSON.parse(policy.stdout.trim()).maxAttempts,3);
  const bad=await run(['promote']);
  assert.equal(bad.code,1);
  assert.match(bad.stderr,/INVALID_POLICY_COMMAND/);
});
