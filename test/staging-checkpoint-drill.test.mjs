import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runStagingCheckpointDrill} from '../src/staging-checkpoint-drill.mjs';

const cli=fileURLToPath(new URL('../src/staging-checkpoint-drill-cli.mjs',import.meta.url));

test('checkpoint fault rehearsal exercises all ten measured transitions without leaking fixture details',async()=>{
 const expected=['claim','prefix','complete','cancel'].flatMap(name=>['before','after'].map(phase=>name+'-'+phase+'-commit'));
 expected.push('cancel-while-resuming','relock-while-resuming');
 const report=await runStagingCheckpointDrill();
 assert.deepEqual(report,{schema:'eternyx-checkpoint-drill-v1',passed:true,scope:'disposable-local-fixtures',
  liveDeploymentVerified:false,checks:expected.map(id=>({id,passed:true}))});
 const child=spawnSync(process.execPath,[cli],{encoding:'utf8',timeout:15000});
 assert.equal(child.status,0,child.stderr);
 assert.deepEqual(JSON.parse(child.stdout),report);
 assert.doesNotMatch(child.stdout,/ownerBinding|approvalCommand|\.sqlite|example\.com/);
});

test('checkpoint drill does not accept real endpoints or operator-supplied inputs',()=>{
 const child=spawnSync(process.execPath,[cli,'https://example.invalid/'],{encoding:'utf8',timeout:5000});
 assert.equal(child.status,2);
 assert.equal(child.stdout,'');
 assert.match(child.stderr,/Usage:/);
 assert.doesNotMatch(child.stderr,/example\.invalid/);
});
