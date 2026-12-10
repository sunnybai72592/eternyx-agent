import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createEvolutionBenchmark,benchmarkCatalog,benchmarkEvidence,toPolicyProposal,verifyReport,BENCHMARK_CONSENT,MIN_PAIRED_OBSERVATIONS} from '../src/evolution-benchmark.mjs';
import {openPolicyArtifacts} from '../src/policy-artifacts.mjs';

const cli=fileURLToPath(new URL('../src/evolution-benchmark-cli.mjs',import.meta.url));

// A baseline that answers every held-out case correctly.
function catalogCase(prompt){
  return benchmarkCatalog().cases.find(c=>c.prompt===prompt);
}
function correctProvider(id='baseline'){
  const answers=new Map(benchmarkCatalog().cases.map(c=>[c.prompt,c.expected]));
  return {id,answer:p=>answers.get(p)??null};
}
// A candidate that answers nothing at all.
function emptyProvider(id='candidate'){
  return {id,answer:()=>null};
}
// A candidate that answers every case like the baseline except for the
// cases it is told to win and the cases it is told to lose.
function mixedProvider(wins,loses,id='candidate'){
  const byId=new Map(benchmarkCatalog().cases.map(c=>[c.id,c]));
  const winIds=new Set(wins.map(([cid])=>cid));
  const loseIds=new Set(loses.map(([cid])=>cid));
  return {id,answer:p=>{
    const c=catalogCase(p);
    if(winIds.has(c.id))return c.expected;
    if(loseIds.has(c.id))return 'WRONG';
    return c.expected??null;
  }};
}

test('the suite is fixed, held out and pinned by hash',()=>{
  const catalog=benchmarkCatalog();
  assert.equal(catalog.suite,'eternyx-evolution-heldout-v1');
  assert.equal(catalog.cases.length,11);
  assert.match(catalog.suiteHash,/^[a-f0-9]{64}$/);
  // A caller gets a copy: the suite cannot be extended from outside.
  catalog.cases.push({id:'injected',category:'x',prompt:'x',expected:'x'});
  assert.equal(benchmarkCatalog().cases.length,11);
});

test('a benchmark requires two different providers',()=>{
  assert.throws(()=>createEvolutionBenchmark({baseline:correctProvider(),candidate:{id:'baseline',answer:()=>null}}),/BENCHMARK_PROVIDER_CONFLICT/);
  const shared=correctProvider();
  assert.throws(()=>createEvolutionBenchmark({baseline:shared,candidate:shared}),/BENCHMARK_PROVIDER_CONFLICT/);
  assert.throws(()=>createEvolutionBenchmark({baseline:{id:'x'},candidate:correctProvider()}),/INVALID_BENCHMARK_PROVIDER/);
});

test('a benchmark run needs the fixed-suite consent',()=>{
  const b=createEvolutionBenchmark({baseline:correctProvider(),candidate:correctProvider('candidate')});
  assert.throws(()=>b.run({consent:'yes'}),/BENCHMARK_CONSENT_REQUIRED/);
  assert.throws(()=>b.run(),/INVALID_BENCHMARK_REQUEST/);
  assert.equal(b.status(),'ready');
});

test('a candidate that ties the baseline is not an improvement',()=>{
  const catalog=benchmarkCatalog();
  const baseline=correctProvider();
  const candidate={id:'candidate',answer:p=>catalog.cases.find(c=>c.prompt===p)?.expected??null};
  const b=createEvolutionBenchmark({baseline,candidate});
  const report=b.run({consent:BENCHMARK_CONSENT});
  assert.equal(report.metrics.paired,catalog.cases.length);
  assert.equal(report.metrics.candidateWins,0);
  assert.equal(report.verdict,'hold');
  assert.equal(report.verdictReason,'CANDIDATE_DID_NOT_IMPROVE');
});

test('a candidate that regresses is held regardless of its wins',()=>{
  const catalog=benchmarkCatalog();
  // The baseline fails one case, the candidate fixes it and breaks another.
  const baseline={id:'baseline',answer:p=>{const c=catalog.cases.find(x=>x.prompt===p);if(c?.id==='heldout-sum')return null;return c?.expected??null;}};
  const candidate=mixedProvider([['heldout-sum',true]],[['heldout-product',false]]);
  const b=createEvolutionBenchmark({baseline,candidate});
  const report=b.run({consent:BENCHMARK_CONSENT});
  assert.equal(report.metrics.candidateWins,1);
  assert.equal(report.metrics.candidateLosses,1);
  assert.deepEqual(report.regressions,['heldout-product']);
  assert.equal(report.verdict,'hold');
  assert.equal(report.verdictReason,'REGRESSION_DETECTED');
  // A regression also blocks the proposal request entirely.
  assert.throws(()=>toPolicyProposal(report,{rule:'x'}),/BENCHMARK_NOT_ELIGIBLE/);
});

test('an eligible candidate is measured but never promoted',()=>{
  const catalog=benchmarkCatalog();
  // The baseline errors on one case and the candidate answers it correctly.
  const baseline={id:'baseline',answer:p=>{const c=catalog.cases.find(x=>x.prompt===p);if(c?.id==='heldout-sum')throw Error('boom');return c?.expected??null;}};
  const candidate=correctProvider('candidate');
  const b=createEvolutionBenchmark({baseline,candidate});
  const report=b.run({consent:BENCHMARK_CONSENT});
  assert.equal(report.metrics.candidateWins,1);
  assert.equal(report.metrics.candidateLosses,0);
  assert.equal(report.verdict,'eligible');
  assert.equal(report.promoted,false);
  assert.equal(report.activated,false);
  assert.throws(()=>b.promote(),/BENCHMARK_PROMOTION_LOCKED/);
});

test('an erroring provider is counted as an error and not a refusal',()=>{
  const catalog=benchmarkCatalog();
  const byId=new Map(catalog.cases.map(c=>[c.id,c]));
  // The baseline errs twice and is wrong once. The candidate errs twice and
  // is right once: it wins a case, so the error count is what refuses it.
  const baseline={id:'baseline',answer:p=>{
    const c=catalog.cases.find(x=>x.prompt===p);
    if(c.id==='heldout-sum'||c.id==='heldout-product')throw Error('boom');
    if(c.id==='heldout-gcd')return 'WRONG';
    return c.expected??null;
  }};
  const candidate={id:'candidate',answer:p=>{
    const c=byId.get(catalog.cases.find(x=>x.prompt===p).id);
    if(c.id==='heldout-sum'||c.id==='heldout-product')throw Error('boom');
    return c.expected??null;
  }};
  const b=createEvolutionBenchmark({baseline,candidate});
  const report=b.run({consent:BENCHMARK_CONSENT});
  assert.equal(report.metrics.baselineError,2);
  assert.equal(report.metrics.candidateError,2);
  assert.equal(report.metrics.candidateWins,1);
  assert.equal(report.metrics.candidateLosses,0);
  assert.equal(report.verdict,'hold');
  assert.equal(report.verdictReason,'CANDIDATE_ERROR_NOT_LOWER');
});

test('a benchmark may only be run once',()=>{
  const b=createEvolutionBenchmark({baseline:correctProvider(),candidate:emptyProvider()});
  b.run({consent:BENCHMARK_CONSENT});
  assert.throws(()=>b.run({consent:BENCHMARK_CONSENT}),/BENCHMARK_ALREADY_RUN/);
});

test('the evidence is exactly the shape the hypothesis gate expects',()=>{
  const catalog=benchmarkCatalog();
  const baseline={id:'baseline',answer:p=>{const c=catalog.cases.find(x=>x.prompt===p);if(c?.id==='heldout-sum')return null;return c?.expected??null;}};
  const b=createEvolutionBenchmark({baseline,candidate:correctProvider('candidate')});
  const report=b.run({consent:BENCHMARK_CONSENT});
  const evidence=benchmarkEvidence(report);
  assert.equal(evidence.source,'evolution-benchmark');
  assert.equal(evidence.sourceHash,report.suiteHash);
  assert.deepEqual(Object.keys(evidence.metrics).sort(),['baselineError','candidateError','candidateLosses','candidateWins','paired']);
});

test('the benchmark cannot promote: the Phase B gate decides',()=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-benchmark-'));
  const catalog=benchmarkCatalog();
  const baseline={id:'baseline',answer:p=>{const c=catalog.cases.find(x=>x.prompt===p);if(c?.id==='heldout-sum')throw Error('boom');return c?.expected??null;}};
  const b=createEvolutionBenchmark({baseline,candidate:correctProvider('candidate')});
  const report=b.run({consent:BENCHMARK_CONSENT});
  const proposal=toPolicyProposal(report,{rule:'prefer the exact arithmetic path'});
  const store=openPolicyArtifacts(join(dir,'policy.sqlite'),{mode:'offline-review',scope:{actor:'operator',tenant:'local'}});
  try{
    const candidate=store.propose(proposal);
    // The registry's own gate evaluated the evidence and let it through.
    assert.equal(candidate.gatePassed,true);
    // But it is still only a candidate: activation needs the exact hash.
    assert.equal(store.active('hypothesis.rule'),null);
    assert.throws(()=>store.activate({id:candidate.id,reviewHash:candidate.reviewHash,confirmation:'APPROVE'}),/POLICY_APPROVAL_REQUIRED/);
    store.activate({id:candidate.id,reviewHash:candidate.reviewHash,confirmation:'APPROVE '+candidate.reviewHash});
    assert.equal(store.active('hypothesis.rule').version,candidate.version);
    assert.equal(store.verify().valid,true);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('a losing candidate is refused by the registry gate itself',()=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-benchmark-'));
  const baseline=correctProvider();
  const candidate=mixedProvider([['heldout-sum',true]],[['heldout-product',false]]);
  const b=createEvolutionBenchmark({baseline,candidate});
  const report=b.run({consent:BENCHMARK_CONSENT});
  // The local verdict already refuses it.
  assert.equal(report.verdict,'hold');
  // And even if the evidence were handed over, the registry gate refuses.
  const evidence=benchmarkEvidence(report);
  const store=openPolicyArtifacts(join(dir,'policy.sqlite'),{mode:'offline-review',scope:{actor:'operator',tenant:'local'}});
  try{
    const proposed=store.propose({kind:'hypothesis.rule',payload:{rule:'x'},evidence});
    assert.equal(proposed.gatePassed,false);
    assert.equal(proposed.gateReason,'CANDIDATE_DID_NOT_IMPROVE');
    assert.throws(()=>store.activate({id:proposed.id,reviewHash:proposed.reviewHash,confirmation:'APPROVE '+proposed.reviewHash}),/POLICY_GATE_REFUSED/);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('a tampered report does not verify',()=>{
  const b=createEvolutionBenchmark({baseline:correctProvider(),candidate:emptyProvider()});
  const report=b.run({consent:BENCHMARK_CONSENT});
  assert.equal(verifyReport(report).valid,true);
  const tampered={...report,metrics:{...report.metrics,candidateWins:99}};
  assert.equal(verifyReport(tampered).valid,false);
  assert.equal(verifyReport(tampered).reason,'REPORT_HASH_MISMATCH');
  const otherSuite={...report,suiteHash:'a'.repeat(64)};
  assert.equal(verifyReport(otherSuite).reason,'REPORT_HASH_MISMATCH');
});

test('the CLI shows the suite and verifies a report',()=>{
  const dir=mkdtempSync(join(tmpdir(),'eternyx-benchmark-'));
  const b=createEvolutionBenchmark({baseline:correctProvider(),candidate:emptyProvider()});
  const report=b.run({consent:BENCHMARK_CONSENT});
  const path=join(dir,'report.json');
  writeFileSync(path,JSON.stringify(report));
  const suite=spawnSync(process.execPath,[cli,'suite'],{encoding:'utf8'});
  assert.equal(suite.status,0);
  const parsed=JSON.parse(suite.stdout);
  assert.equal(parsed.suite,'eternyx-evolution-heldout-v1');
  assert.equal(parsed.minPairedObservations,MIN_PAIRED_OBSERVATIONS);
  const verify=spawnSync(process.execPath,[cli,'verify',path],{encoding:'utf8'});
  assert.equal(verify.status,0);
  assert.equal(JSON.parse(verify.stdout).valid,true);
  const evidence=spawnSync(process.execPath,[cli,'evidence',path],{encoding:'utf8'});
  assert.equal(evidence.status,0);
  assert.equal(JSON.parse(evidence.stdout).source,'evolution-benchmark');
  const bad=spawnSync(process.execPath,[cli,'verify',join(dir,'missing.json')],{encoding:'utf8'});
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/REPORT_UNREADABLE/);
  rmSync(dir,{recursive:true,force:true});
});
