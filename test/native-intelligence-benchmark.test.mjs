import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {nativeBenchmarkSuite,runNativeBenchmark} from '../src/native-intelligence-benchmark.mjs';
const seed='00112233445566778899aabbccddeeff',consent='RUN_FIXED_SYNTHETIC_NATIVE_BENCHMARK';
test('seeded native benchmark inputs are reproducible, bounded and seed-specific',()=>{
 const a=nativeBenchmarkSuite(seed);assert.deepEqual(nativeBenchmarkSuite(seed),a);assert.equal(a.inputs.length,4);
 assert.notEqual(nativeBenchmarkSuite('f'.repeat(32)).suiteHash,a.suiteHash);
 assert.throws(()=>nativeBenchmarkSuite('bad'),/INVALID_SEED/);
});
test('benchmark requires explicit synthetic consent',async()=>{
 await assert.rejects(runNativeBenchmark({seed}),/CONSENT_REQUIRED/);
 await assert.rejects(runNativeBenchmark({seed:'bad',consent}),/INVALID_SEED/);
});
test('actual native engines meet 32 seeded checks, with real persistent adaptive workers and denial tests',{timeout:60000},async()=>{
 const r=await runNativeBenchmark({seed,consent});
 assert.equal(r.total,32);assert.equal(r.passed,32,JSON.stringify(r.rows.filter(x=>x.outcome!=='pass')));assert.equal(r.allPassed,true);
 assert.deepEqual(r.domains.map(d=>[d.domain,d.passed,d.total]),[['optimization',8,8],['causal',8,8],['execution',4,4],['authorization',12,12]]);
 assert.ok(r.rows.every(x=>Number.isFinite(x.elapsedMs)&&x.elapsedMs>=0));assert.equal(r.generalIntelligenceMeasured,false);assert.equal(r.modelUsed,false);assert.equal(r.externalActions,false);
 const {scoreHash,rows,domains,environment,timingIncludesHarness,...rest}=r;
 // Restore original key order for the documented score hash.
 const score={schema:rest.schema,suite:rest.suite,seed:rest.seed,suiteHash:rest.suiteHash,total:rest.total,passed:rest.passed,allPassed:rest.allPassed,rows:rows.map(({elapsedMs,...x})=>x),modelUsed:rest.modelUsed,externalActions:rest.externalActions,generalIntelligenceMeasured:rest.generalIntelligenceMeasured};
 assert.equal(scoreHash,createHash('sha256').update(JSON.stringify(score)).digest('hex'));
});
