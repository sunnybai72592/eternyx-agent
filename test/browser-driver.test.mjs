import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestDriver, startTestBrowser } from './helpers/browser-driver.mjs';

test('browser driver startup timeout is bounded and cleanup is idempotent', {timeout:10000}, async t=>{
 const driver=launchTestDriver(process.execPath,['-e','setInterval(()=>{},1000)'],{startupMs:150});
 t.after(()=>driver.stop());
 await assert.rejects(driver.ready,/BROWSER_DRIVER_STARTUP_TIMEOUT/);
 const first=driver.stop();assert.equal(first,driver.stop());await first;
});
test('browser driver premature exit rejects startup rather than hanging', {timeout:10000}, async t=>{
 const driver=launchTestDriver(process.execPath,['-e','process.exit(1)']);
 t.after(()=>driver.stop());
 await assert.rejects(driver.ready,/BROWSER_DRIVER_EARLY_EXIT/);
});
test('browser driver reads a split startup announcement and terminates its own process', {timeout:10000}, async t=>{
 const driver=launchTestDriver(process.execPath,['-e',"process.stdout.write('successfully on ');setTimeout(()=>process.stdout.write('port 12345\\n'),50);setInterval(()=>{},1000)"]);
 t.after(()=>driver.stop());
 assert.equal(await driver.ready,'http://127.0.0.1:12345');await driver.stop();
});

test('only failed bootstrap is retried with cleanup before replacement',async()=>{
 const events=[];let n=0;
 const launch=()=>{const id=++n;events.push('launch'+id);return {ready:Promise.resolve('endpoint'+id),stop:async()=>{events.push('stop'+id);}};};
 const result=await startTestBrowser(launch,async endpoint=>{
  events.push(endpoint);if(endpoint==='endpoint1')throw Error('session timeout');return 'session2';
 },{onRetry:()=>events.push('retry')});
 assert.equal(result.sessionId,'session2');
 assert.deepEqual(events,['launch1','endpoint1','stop1','retry','launch2','endpoint2']);
 await result.driver.stop();
});
test('persistent bootstrap failure fails after exactly two cleaned up attempts',async()=>{
 let launched=0,stopped=0;
 await assert.rejects(startTestBrowser(()=>{launched++;return {ready:Promise.resolve('endpoint'),stop:async()=>{stopped++;}};},async()=>{throw Error('session timeout');}),/session timeout/);
 assert.equal(launched,2);assert.equal(stopped,2);
});
test('cleanup failure or cancellation forbids replacement bootstrap',async()=>{
 let launched=0;
 await assert.rejects(startTestBrowser(()=>{launched++;return {ready:Promise.resolve('endpoint'),stop:async()=>{throw Error('cleanup failed');}};},async()=>{throw Error('session timeout');}),/cleanup failed/);
 assert.equal(launched,1);
 const controller=new AbortController();let cleaned=0;
 await assert.rejects(startTestBrowser(()=>({ready:Promise.resolve('endpoint'),stop:async()=>{cleaned++;}}),async()=>{controller.abort();throw Error('cancelled');},{signal:controller.signal}),{name:'AbortError'});
 assert.equal(cleaned,1);
});
