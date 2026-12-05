import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {adversarialSuite,runAdversarialBenchmark} from '../src/adversarial-intelligence-benchmark.mjs';
const seed='789abcde00112233445566778899aabb',consent='RUN_FIXED_SYNTHETIC_ADVERSARIAL_BENCHMARK';
test('V2 seed is reproducible and expands to six bounded rounds',()=>{
 const a=adversarialSuite(seed);assert.deepEqual(adversarialSuite(seed),a);assert.equal(a.inputs.length,6);
 assert.notEqual(adversarialSuite('f'.repeat(32)).suiteHash,a.suiteHash);
 assert.throws(()=>adversarialSuite('bad'),/INVALID_SEED/);
});
test('adversarial benchmark requires explicit synthetic consent',async()=>{
 await assert.rejects(runAdversarialBenchmark({seed}),/CONSENT_REQUIRED/);
 await assert.rejects(runAdversarialBenchmark({seed:'bad',consent}),/INVALID_SEED/);
});
test('actual V2 reasoning and dataflow engines pass 48 seeded checks',{timeout:60000},async()=>{
 const r=await runAdversarialBenchmark({seed,consent});
 assert.equal(r.total,48);assert.equal(r.passed,48,JSON.stringify(r.rows.filter(x=>x.outcome!=='pass')));assert.equal(r.allPassed,true);
 assert.deepEqual(r.domains.map(d=>[d.domain,d.passed,d.total]),[['optimization',12,12],['causal',12,12],['dataflow',6,6],['adversarial',18,18]]);
 assert.ok(r.rows.every(x=>Number.isFinite(x.elapsedMs)&&x.elapsedMs>=0));
 assert.equal(r.modelUsed,false);assert.equal(r.externalActions,false);assert.equal(r.generalIntelligenceMeasured,false);
 const {scoreHash,rows,domains,environment,timingIncludesHarness,...rest}=r;
 const score={schema:rest.schema,suite:rest.suite,seed:rest.seed,suiteHash:rest.suiteHash,total:rest.total,passed:rest.passed,allPassed:rest.allPassed,rows:rows.map(({elapsedMs,...x})=>x),modelUsed:rest.modelUsed,externalActions:rest.externalActions,generalIntelligenceMeasured:rest.generalIntelligenceMeasured};
 assert.equal(scoreHash,createHash('sha256').update(JSON.stringify(score)).digest('hex'));
});
