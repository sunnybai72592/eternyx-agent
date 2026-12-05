import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {acceptCognitiveLifecycle} from '../src/cognitive-acceptance.mjs';
const cli=fileURLToPath(new URL('../src/cognitive-cli.mjs',import.meta.url));
const driver=fileURLToPath(new URL('./helpers/cognitive-pty.py',import.meta.url));
function invoke(args,accept){
 const interactive=['prepare','approve','purge'].includes(args[0]);
 const command=interactive?'python3':process.execPath;
 const params=interactive?[driver,process.execPath,cli,accept?'accept':'decline',...args]:[cli,...args];
 const p=spawnSync(command,params,{encoding:'utf8',timeout:15000,maxBuffer:1048576});
 assert.ifError(p.error);assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
}
test('real separate Linux terminal processes retain, approve, compare and purge reviewed decisions',{skip:process.platform!=='linux',timeout:120000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'eternyx-cognitive-pty-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const result=await acceptCognitiveLifecycle(root,{invoke});
 assert.deepEqual(result,{state:'passed',retentionDeniedWithoutLedger:true,approvalDeniedWithoutResult:true,reopenedReceiptVerified:true,changedEvidenceDetected:true,purgeConfirmed:true,externalActions:false});
});
test('release cognitive lifecycle exercises actual local console and SQLite',async t=>{
 const root=mkdtempSync(join(tmpdir(),'eternyx-cognitive-release-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 assert.equal((await acceptCognitiveLifecycle(root)).state,'passed');
});
