import test from 'node:test';
import assert from 'node:assert/strict';
import { launchTestDriver } from './helpers/browser-driver.mjs';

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
