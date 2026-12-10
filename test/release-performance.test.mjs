import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {measureReleasePerformance,PERFORMANCE_CEILINGS,validatePerformanceCeilings} from '../src/release-performance.mjs';
import {acceptWebBoundary,runBoundaryLeg,findChrome,findChromeDriver} from '../src/web-acceptance.mjs';
import {startLocalWeb} from '../src/local-web.mjs';

test('the release performance gate measures every operator workload',async()=>{
 const report=await measureReleasePerformance({iterations:2});
 assert.equal(report.state,'passed');
 assert.deepEqual(report.violations,[]);
 const ids=report.measurements.map(m=>m.id).sort();
 assert.deepEqual(ids,['audit.append-and-verify','durable-queue.submit-and-dispatch','memory.write-and-read','operations.catalog','operations.reviewed-mission']);
 for(const row of report.measurements){
  assert.ok(row.p95Ms>=0&&row.maxMs>=row.p95Ms,'the percentiles must be ordered');
 }
});
test('the resource ceilings are enforced, so a heavy regression fails the gate',async()=>{
 const report=await measureReleasePerformance({iterations:1,ceilings:{...PERFORMANCE_CEILINGS,'operations.catalog':0}});
 assert.equal(report.state,'failed');
 assert.ok(report.violations.some(v=>v.id==='operations.catalog'&&v.kind==='p95'));
});
test('the security boundary and origin isolation hold on the local runtime',async()=>{
 const web=await startLocalWeb({port:0});
 try{
  const boundary=await runBoundaryLeg({origin:web.origin});
  assert.equal(boundary.state,'passed');
  assert.match(boundary.policy,/frame-ancestors 'none'/);
 }finally{await web.close();}
});
test('the browser accessibility leg passes when Chrome is installed',async t=>{
 if(!findChrome()||!findChromeDriver())return t.skip('Chrome is not installed');
 const report=await acceptWebBoundary();
 assert.equal(report.state,'passed');
 const browser=report.browser;
 assert.equal(browser.state,'passed');
 for(const page of browser.pages){
  assert.deepEqual(page.unnamed,[],'every control on '+page.path+' needs an accessible name');
  assert.equal(page.inlineHandlers,0);
  assert.equal(page.inlineScript,0);
  assert.ok(page.lang);
 }
});
test('the release gate references every new acceptance leg',async()=>{
 const source=await readFile(new URL('../src/release-acceptance.mjs',import.meta.url),'utf8');
 for(const id of ['durable-store-crash-recovery','release-latency-and-resource-ceilings','browser-accessibility-and-security-boundary','local-model-synthetic-acceptance'])assert.ok(source.includes(id),'the release gate must include '+id);
});

test('performance ceilings reject absent, extra, nonnumeric, negative and nonfinite limits',()=>{
 const {peakHeapMb,...missing}=PERFORMANCE_CEILINGS;
 for(const limits of [missing,{...PERFORMANCE_CEILINGS,extra:1},null,[],
  ...[NaN,Infinity,-1,'400',undefined].map(value=>({...PERFORMANCE_CEILINGS,'operations.catalog':value}))]){
  assert.throws(()=>validatePerformanceCeilings(limits),/INVALID_PERFORMANCE_CEILINGS/);
 }
 const snapshot=validatePerformanceCeilings({...PERFORMANCE_CEILINGS});
 assert.ok(Object.isFrozen(snapshot));
 assert.deepEqual(snapshot,PERFORMANCE_CEILINGS);
});
test('the benchmark preserves the caller directory and unrelated files on success and denial',async t=>{
 const parent=await mkdtemp(join(tmpdir(),'eternyx-performance-parent-'));
 t.after(()=>rm(parent,{recursive:true,force:true}));
 const marker=join(parent,'keep.txt');
 await writeFile(marker,'preserve');
 await assert.rejects(()=>measureReleasePerformance({dir:parent,iterations:0}),/INVALID_PERFORMANCE_ITERATIONS/);
 await assert.rejects(()=>measureReleasePerformance({dir:parent,ceilings:{}}),/INVALID_PERFORMANCE_CEILINGS/);
 assert.deepEqual(await readdir(parent),['keep.txt']);
 const report=await measureReleasePerformance({dir:parent,iterations:1});
 assert.equal(report.state,'passed');
 assert.equal(await readFile(marker,'utf8'),'preserve');
 assert.deepEqual(await readdir(parent),['keep.txt']);
});
test('zero maximum and resource ceilings fail with actual measured values',async()=>{
 const report=await measureReleasePerformance({iterations:1,ceilings:{...PERFORMANCE_CEILINGS,maxSingleOperationMs:0,peakRssMb:0,peakHeapMb:0}});
 assert.equal(report.state,'failed');
 for(const row of report.measurements)assert.ok(report.violations.some(v=>v.id===row.id&&v.kind==='max'&&v.measuredMs>0));
 for(const kind of ['peak-rss','peak-heap'])assert.ok(report.violations.some(v=>v.kind===kind&&v.measuredMb>0));
});
