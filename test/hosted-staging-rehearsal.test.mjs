import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {runHostedStagingRehearsal} from '../src/hosted-staging-rehearsal.mjs';

const cli=fileURLToPath(new URL('../src/hosted-staging-rehearsal-cli.mjs',import.meta.url));
const ids=['native-access-boundary','admission-prevents-dispatch','legacy-receipt-before-upgrade',
 'ordered-migrations-preserve-receipt','planner-previews-without-enqueueing','second-account-cannot-control-owner-job',
 'exact-one-use-approval','worker-completes-once-and-survives-reopen','read-only-evidence-verifies-independently',
 'relock-preserves-both-receipts'];

test('complete staging rehearsal is deterministic, local-only and passes all ten gates',async()=>{
 const report=await runHostedStagingRehearsal();
 assert.deepEqual(report,{
  schema:'eternyx-hosted-staging-rehearsal-v1',passed:true,scope:'disposable-local-fixture',liveDeploymentVerified:false,
  checks:ids.map(id=>({id,passed:true}))
 });
 assert.deepEqual(await runHostedStagingRehearsal(),report);
 const child=spawnSync(process.execPath,[cli],{encoding:'utf8'});
 assert.equal(child.status,0,child.stderr);
 assert.deepEqual(JSON.parse(child.stdout),report);
});

test('rehearsal does not accept operator paths, URLs, credentials or free-form data as arguments',()=>{
 const child=spawnSync(process.execPath,[cli,'https://example.test/'],{encoding:'utf8'});
 assert.equal(child.status,2);
 assert.equal(child.stdout,'');
 assert.match(child.stderr,/Usage:/);
 assert.doesNotMatch(child.stderr,/example.test/);
});

test('missing migration fails the gate without reporting later stages or exposing artifacts',t=>{
 const dir=mkdtempSync(join(tmpdir(),'eternyx-rehearsal-regression-'));
 t.after(()=>rmSync(dir,{force:true,recursive:true}));
 for(const subdir of ['src','staging'])mkdirSync(join(dir,subdir));
 for(const path of ['src/hosted-staging-rehearsal-cli.mjs','src/hosted-staging-rehearsal.mjs','src/staging-receipt.mjs',
  'staging/worker.mjs','staging/001-sample-jobs.sql','staging/002-reconcile-totals.sql','staging/004-combined-mission.sql',
  'staging/005-composed-mission.sql']){
  copyFileSync(new URL('../'+path,import.meta.url),join(dir,path));
 }
 const child=spawnSync(process.execPath,[join(dir,'src','hosted-staging-rehearsal-cli.mjs')],{encoding:'utf8'});
 assert.equal(child.status,1,child.stderr);
 const report=JSON.parse(child.stdout);
 assert.equal(report.passed,false);
 assert.equal(report.liveDeploymentVerified,false);
 assert.deepEqual(report.checks,[...ids.slice(0,3).map(id=>({id,passed:true})),{id:ids[3],passed:false}]);
 assert.doesNotMatch(child.stdout,/example\.com|ownerBinding|approvalCommand|\.sqlite/);
});
