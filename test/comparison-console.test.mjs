import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseComparisonConsoleArgs,runComparisonConsole,safeConsoleJSON} from '../src/comparison-console.mjs';
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'eternyx-console-')),src=join(root,'in'),out=join(root,'out'),db=join(root,'ledger.sqlite');
 mkdirSync(src,{mode:0o700});mkdirSync(out,{mode:0o700});
 writeFileSync(join(src,'a.txt'),'alpha alpha π');writeFileSync(join(src,'b.txt'),'beta alpha');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const common=[db,src,out,'report.json'];
 return {db,src,out,file:join(out,'report.json'),args:['run',...common,'mission1','alpha','b.txt','a.txt'],history:(command,id)=>[command,...common,id,'a.txt','b.txt']};
}
const exactAnswer=prompt=>prompt.match(/APPROVE [a-f0-9]{64}/)[0];
function operator(f,refuse=-1){
 const messages=[],prompts=[];
 return {messages,prompts,io:{write:v=>messages.push(JSON.parse(v)),ask:async prompt=>{
  const review=messages.at(-1);assert.ok(review.review);assert.ok(prompt.includes(review.review.reviewHash));assert.equal(existsSync(f.file),false);
  prompts.push(review.stage);return prompts.length===refuse?null:exactAnswer(prompt);
 }}};
}
test('actual files, workers and durable artifact through four separate operator reviews',async t=>{
 const f=fixture(t),o=operator(f),result=await runComparisonConsole(f.args,o.io);
 assert.equal(result.state,'completed');assert.deepEqual(o.prompts,['source-read','source-read','comparison','publication']);
 assert.equal(o.messages[0].review.manifest.file,'a.txt');assert.equal(o.messages[0].review.result,null);
 const report=JSON.parse(readFileSync(f.file,'utf8'));
 assert.equal(report.comparisonResult.comparison.total.occurrences,3);
 assert.equal(o.messages.at(-1).publicationReceipt.operation,'created');
 const history=[];const inspected=await runComparisonConsole(f.history('inspect',result.id),{write:v=>history.push(JSON.parse(v))});
 assert.equal(inspected.state,'completed');assert.equal(history[0].receiptVerified,true);assert.equal(Object.hasOwn(history[0],'report'),false);
 const observed=[];await runComparisonConsole(f.history('observe',result.id),{write:v=>observed.push(JSON.parse(v))});
 assert.equal(observed[0].observation.observation,'matching-bytes');
 writeFileSync(f.file,'different');
 await runComparisonConsole(f.history('observe',result.id),{write:v=>observed.push(JSON.parse(v))});
 assert.equal(observed[1].observation.observation,'different-bytes');
});
test('EOF at first read cancels without later approvals or output',async t=>{
 const f=fixture(t),o=operator(f,1),result=await runComparisonConsole(f.args,o.io);
 assert.equal(result.state,'cancelled');assert.deepEqual(o.prompts,['source-read']);assert.equal(existsSync(f.file),false);
});
test('refusing comparison prevents publication preparation',async t=>{
 const f=fixture(t),o=operator(f,3),result=await runComparisonConsole(f.args,o.io);
 assert.equal(result.state,'cancelled');assert.deepEqual(o.prompts,['source-read','source-read','comparison']);assert.equal(existsSync(f.file),false);
});
test('refusing publication durably cancels the event and a restart does not revive it',async t=>{
 const f=fixture(t),o=operator(f,4),result=await runComparisonConsole(f.args,o.io);
 assert.equal(result.state,'cancelled');assert.ok(result.id);assert.equal(existsSync(f.file),false);
 const o2=operator(f),again=await runComparisonConsole(f.args,o2.io);
 assert.equal(again.state,'cancelled');assert.deepEqual(o2.prompts,['source-read','source-read','comparison']);assert.equal(existsSync(f.file),false);
 const history=[];await runComparisonConsole(f.history('inspect',result.id),{write:v=>history.push(JSON.parse(v))});
 assert.equal(history[0].receiptVerified,false);
});
test('executable rejects piped approvals before creating a database',t=>{
 const f=fixture(t),cli=fileURLToPath(new URL('../src/comparison-report-cli.mjs',import.meta.url));
 const run=spawnSync(process.execPath,[cli,...f.args],{input:'APPROVE anything\n',encoding:'utf8',timeout:10000});
 assert.equal(run.status,1,run.stderr);assert.match(run.stderr,/INTERACTIVE_TERMINAL_REQUIRED/);assert.equal(existsSync(f.db),false);
 const inspect=spawnSync(process.execPath,[cli,...f.history('inspect','00000000-0000-0000-0000-000000000000')],{encoding:'utf8',timeout:10000});
 assert.equal(inspect.status,1);assert.match(inspect.stderr,/CONSOLE_LEDGER_REQUIRED/);assert.equal(existsSync(f.db),false);
});
test('argument validation and terminal display preserve data without active controls',t=>{
 const f=fixture(t);
 assert.deepEqual(parseComparisonConsoleArgs(f.args).files,['a.txt','b.txt']);
 for(const args of [f.args.slice(0,-1),[...f.args,'a.txt'],f.args.map(x=>x==='a.txt'?'../a.txt':x),f.args.map(x=>x==='report.json'?'script.sh':x)])assert.throws(()=>parseComparisonConsoleArgs(args),/Usage/);
 const text='\x1b[31m\u009b\u202e\u2028\u200b\u{e0001}';const displayed=safeConsoleJSON({text});
 assert.equal(/[\x1b\u009b\u202e\u2028\u200b\u{e0001}]/u.test(displayed),false);assert.equal(JSON.parse(displayed).text,text);
});
