import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {acceptSpecialistLifecycle} from '../src/specialist-acceptance.mjs';
import {parseSpecialistArgs,verifySpecialistReport} from '../src/specialist-console.mjs';
const cli=fileURLToPath(new URL('../src/specialist-cli.mjs',import.meta.url)),driver=fileURLToPath(new URL('./helpers/specialist-pty.py',import.meta.url));
const interactive=new Set(['prepare','execute','publish','cancel','recover','observe-report','cancel-report']);
function invoke(args,accept=true){
 const tty=interactive.has(args[1]);
 const p=spawnSync(tty?'python3':process.execPath,tty?[driver,process.execPath,cli,accept?'accept':'decline',...args]:[cli,...args],{encoding:'utf8',timeout:20000,maxBuffer:2*1024*1024});
 assert.ifError(p.error);assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
}
function fixture(t){const dir=mkdtempSync(join(realpathSync(tmpdir()),'specialist-release-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
test('actual separate terminal processes complete ten specialist lifecycle checks',{skip:process.platform!=='linux',timeout:120000},async t=>{
 const r=await acceptSpecialistLifecycle(fixture(t),{invoke});assert.equal(r.state,'passed');assert.equal(r.checks.length,10);assert.equal(new Set(r.checks).size,10);
});
test('local release specialist lifecycle uses actual stores and workers',{skip:process.platform!=='linux',timeout:60000},async t=>{
 assert.equal((await acceptSpecialistLifecycle(fixture(t))).checks.length,10);
});
test('report grammar denies invalid publication IDs, duplicate comparison and unsupported reports',()=>{
 const id='12345678-1234-1234-1234-123456789abc';
 assert.equal(parseSpecialistArgs(['--local-rehearsal','inspect-report','a','b',id,'c','d']).interactive,false);
 assert.equal(parseSpecialistArgs(['--local-rehearsal','observe-report','a','b',id,'c','d']).interactive,true);
 assert.throws(()=>parseSpecialistArgs(['--local-rehearsal','cancel-report','a','b','bad','c','d']),/USAGE/);
 assert.throws(()=>parseSpecialistArgs(['--local-rehearsal','compare','a','b','same','same']),/USAGE/);
 assert.throws(()=>verifySpecialistReport({}),/REPORT_DENIED/);
});
