import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {measureReleasePerformance,PERFORMANCE_CEILINGS} from '../src/release-performance.mjs';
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
