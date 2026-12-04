import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
const cli=fileURLToPath(new URL('../src/comparison-report-cli.mjs',import.meta.url));
const driver=fileURLToPath(new URL('./helpers/comparison-pty.py',import.meta.url));
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'eternyx-pty-')),src=join(root,'input'),out=join(root,'output'),db=join(root,'ledger.sqlite');
 mkdirSync(src,{mode:0o700});mkdirSync(out,{mode:0o700});
 writeFileSync(join(src,'a.txt'),'alpha alpha π');writeFileSync(join(src,'b.txt'),'beta alpha');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const common=[db,src,out,'report.json'];
 return {db,output:join(out,'report.json'),args:['run',...common,'pty-mission','alpha','a.txt','b.txt'],history:(command,id)=>[command,...common,id,'a.txt','b.txt']};
}
function terminal(f,mode){
 const run=spawnSync('python3',[driver,process.execPath,cli,mode,f.output,...f.args],{encoding:'utf8',timeout:40000,maxBuffer:1048576});
 assert.ifError(run.error);assert.equal(run.status,0,run.stderr);return JSON.parse(run.stdout);
}
function record(f){
 const db=new DatabaseSync(f.db,{readOnly:true});try{return db.prepare('SELECT id,state FROM artifact_runs').get();}finally{db.close();}
}
function history(f,command,id){
 const p=spawnSync(process.execPath,[cli,...f.history(command,id)],{encoding:'utf8',timeout:10000,maxBuffer:1048576});
 assert.ifError(p.error);assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
}
test('real Linux pseudo-terminal completes four exact approvals and verifies after process exit',{skip:process.platform!=='linux',timeout:50000},t=>{
 const f=fixture(t);assert.deepEqual(terminal(f,'complete'),{exitCode:0,prompts:4});
 const r=record(f);assert.equal(r.state,'completed');
 const report=JSON.parse(readFileSync(f.output,'utf8'));assert.equal(report.comparisonResult.comparison.total.occurrences,3);
 const inspected=history(f,'inspect',r.id);assert.equal(inspected.state,'completed');assert.equal(inspected.receiptVerified,true);
 assert.equal(history(f,'observe',r.id).observation.observation,'matching-bytes');
});
test('real terminal refuses final publication and preserves durable cancellation',{skip:process.platform!=='linux',timeout:50000},t=>{
 const f=fixture(t);assert.deepEqual(terminal(f,'cancel'),{exitCode:2,prompts:4});assert.equal(existsSync(f.output),false);
 const r=record(f);assert.equal(r.state,'cancelled');const inspected=history(f,'inspect',r.id);
 assert.equal(inspected.state,'cancelled');assert.equal(inspected.receiptVerified,false);
});
